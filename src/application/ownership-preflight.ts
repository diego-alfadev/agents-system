import {
  classifyOwnershipCollisions,
  type OwnershipClaim,
  type OwnershipEvidenceBatch,
} from "../domain/ownership";
import { primaryFilesystemResourceKey } from "../adapters/node-filesystem-identity";

export interface PreflightIdentityDiagnostic {
  code: string;
  severity: "warning" | "block";
  path: string;
}

export interface PreflightIdentitySnapshot {
  absolutePath: string;
  resourceKeys: readonly string[];
  blocked: boolean;
  diagnostics: readonly PreflightIdentityDiagnostic[];
}

export interface FilesystemIdentityPort<Input, Snapshot extends PreflightIdentitySnapshot> {
  inspect(input: Input): Promise<Snapshot>;
  revalidate(snapshot: Snapshot): Promise<{
    valid: boolean;
    changedFields: readonly string[];
    current: Snapshot;
  }>;
}

export interface OwnershipEvidenceProvider {
  providerId: string;
  collect(): Promise<OwnershipEvidenceBatch>;
  revalidate(previous: OwnershipEvidenceBatch): Promise<OwnershipEvidenceBatch>;
}

export interface OwnershipPreflightClaim<Input> {
  claim: OwnershipClaim;
  identityInput?: Input;
}

export interface OwnershipPreflightPlan<Input> {
  operationId: string;
  claims: readonly OwnershipPreflightClaim<Input>[];
}

export interface OwnershipPreflightPorts<Input, Snapshot extends PreflightIdentitySnapshot> {
  filesystem: FilesystemIdentityPort<Input, Snapshot>;
  evidenceProviders: readonly OwnershipEvidenceProvider[];
}

export interface OwnershipPreflightDiagnostic {
  code: string;
  severity: "warning" | "block";
  source: "identity" | "evidence" | "collision";
  subject: string;
}

export interface PreparedOwnershipPreflight<Snapshot extends PreflightIdentitySnapshot> {
  operationId: string;
  outcome: "allow" | "warn";
  claims: readonly OwnershipClaim[];
  identitySnapshots: readonly Snapshot[];
  evidence: readonly OwnershipEvidenceBatch[];
  providerIds: readonly string[];
  evidenceFingerprints: readonly string[];
}

export interface OwnershipPreflightResult<Snapshot extends PreflightIdentitySnapshot> {
  outcome: "allow" | "warn" | "block";
  diagnostics: readonly OwnershipPreflightDiagnostic[];
  prepared?: PreparedOwnershipPreflight<Snapshot>;
}

export async function prepareOwnershipPreflight<
  Input,
  Snapshot extends PreflightIdentitySnapshot,
>(
  plan: OwnershipPreflightPlan<Input>,
  ports: OwnershipPreflightPorts<Input, Snapshot>,
): Promise<OwnershipPreflightResult<Snapshot>> {
  const inspected = await Promise.all(plan.claims.map(async ({ claim, identityInput }) => {
    if (identityInput === undefined) return { claim: { ...claim } };
    const snapshot = await ports.filesystem.inspect(identityInput);
    const resourceId = primaryFilesystemResourceKey(snapshot.resourceKeys);
    return { claim: { ...claim, ...(resourceId ? { resourceId } : {}) }, snapshot };
  }));
  const evidence = await Promise.all(ports.evidenceProviders.map((item) => item.collect()));
  // Providers may name a file by any of its aliases; collisions compare one key per file.
  const aliases = new Map<string, string>();
  for (const { snapshot } of inspected) {
    const primary = snapshot ? primaryFilesystemResourceKey(snapshot.resourceKeys) : undefined;
    if (primary) for (const key of snapshot!.resourceKeys) aliases.set(key, primary);
  }
  const canonical = (resourceId: string) => aliases.get(resourceId) ?? resourceId;
  const claims = [
    ...inspected.map(({ claim }) => claim),
    ...evidence.flatMap((item) => item.claims.map((claim) => ({
      ...claim,
      resourceId: canonical(claim.resourceId),
      ancestorResourceIds: claim.ancestorResourceIds.map(canonical),
    }))),
  ];
  const diagnostics = evaluate(
    claims,
    inspected.flatMap(({ snapshot }) => snapshot ? identityDiagnostics(snapshot) : []),
    evidence,
  );
  const outcome = outcomeOf(diagnostics);
  if (outcome === "block") return { outcome, diagnostics };
  return {
    outcome,
    diagnostics,
    prepared: {
      operationId: plan.operationId,
      outcome,
      claims,
      identitySnapshots: inspected.flatMap(({ snapshot }) => snapshot ? [snapshot] : []),
      evidence,
      providerIds: ports.evidenceProviders.map(({ providerId }) => providerId),
      evidenceFingerprints: evidence.map(evidenceFingerprint),
    },
  };
}

export async function revalidateOwnershipPreflight<
  Input,
  Snapshot extends PreflightIdentitySnapshot,
>(
  prepared: PreparedOwnershipPreflight<Snapshot>,
  ports: OwnershipPreflightPorts<Input, Snapshot>,
): Promise<{ valid: boolean; diagnostics: readonly OwnershipPreflightDiagnostic[] }> {
  const diagnostics: OwnershipPreflightDiagnostic[] = [];
  const identities = await Promise.all(
    prepared.identitySnapshots.map((snapshot) => ports.filesystem.revalidate(snapshot)),
  );
  for (const [index, result] of identities.entries()) {
    if (!result.valid) diagnostics.push({
      code: "identity-drift", severity: "block", source: "identity",
      subject: prepared.identitySnapshots[index]!.absolutePath,
    });
  }

  const providers = new Map(ports.evidenceProviders.map((item) => [item.providerId, item]));
  const currentProviderIds = [...providers.keys()].sort();
  if (JSON.stringify(currentProviderIds) !== JSON.stringify([...prepared.providerIds].sort())) {
    diagnostics.push({
      code: "evidence-provider-set-drift", severity: "block", source: "evidence",
      subject: currentProviderIds.join(","),
    });
  }
  for (const [index, previous] of prepared.evidence.entries()) {
    const providerId = prepared.providerIds[index]!;
    const provider = providers.get(providerId);
    if (!provider) {
      diagnostics.push({
        code: "evidence-provider-missing", severity: "block", source: "evidence",
        subject: providerId,
      });
      continue;
    }
    const current = await provider.revalidate(previous);
    if (evidenceFingerprint(current) !== prepared.evidenceFingerprints[index]) diagnostics.push({
      code: "evidence-drift", severity: "block", source: "evidence",
      subject: providerId,
    });
  }
  diagnostics.sort(compareDiagnostics);
  return { valid: diagnostics.length === 0, diagnostics };
}

function evaluate(
  claims: readonly OwnershipClaim[],
  identity: OwnershipPreflightDiagnostic[],
  evidence: readonly OwnershipEvidenceBatch[],
): OwnershipPreflightDiagnostic[] {
  const diagnostics = [...identity];
  for (const batch of evidence) {
    diagnostics.push(...batch.diagnostics.map((item) => ({
      code: item.code, severity: item.severity, source: "evidence" as const,
      subject: item.sourcePath ?? item.providerId,
    })));
    if (batch.state !== "verified") {
      const code = `evidence-${batch.state}`;
      const severity = batch.state === "unavailable" ? "warning" : "block";
      if (!batch.diagnostics.some((item) => item.code === code && item.severity === severity)) {
        diagnostics.push({ code, severity, source: "evidence", subject: batch.providerId });
      }
    }
  }
  const collision = classifyOwnershipCollisions(claims);
  diagnostics.push(...collision.findings.map((finding) => ({
    code: finding.kind, severity: finding.severity, source: "collision" as const,
    subject: finding.claimIds.join(","),
  })));
  return diagnostics.sort(compareDiagnostics);
}

function identityDiagnostics(snapshot: PreflightIdentitySnapshot): OwnershipPreflightDiagnostic[] {
  const diagnostics = snapshot.diagnostics.map((item) => ({
    code: item.code, severity: item.severity, source: "identity" as const, subject: item.path,
  }));
  if (snapshot.blocked && !diagnostics.some(({ severity }) => severity === "block")) diagnostics.push({
    code: "identity-blocked", severity: "block", source: "identity",
    subject: snapshot.absolutePath,
  });
  if (snapshot.resourceKeys.length === 0) diagnostics.push({
    code: "missing-resource-identity", severity: "block", source: "identity",
    subject: snapshot.absolutePath,
  });
  return diagnostics;
}

function outcomeOf(diagnostics: readonly OwnershipPreflightDiagnostic[]): "allow" | "warn" | "block" {
  return diagnostics.some(({ severity }) => severity === "block")
    ? "block" : diagnostics.length > 0 ? "warn" : "allow";
}

function evidenceFingerprint(batch: OwnershipEvidenceBatch): string {
  return canonicalJson({
    providerId: batch.providerId,
    providerVersion: batch.providerVersion,
    state: batch.state,
    claims: batch.claims,
    portableClaims: batch.portableClaims,
    sources: batch.sources,
    diagnostics: batch.diagnostics,
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).sort().join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function compareDiagnostics(a: OwnershipPreflightDiagnostic, b: OwnershipPreflightDiagnostic): number {
  return `${a.code}\0${a.source}\0${a.subject}`.localeCompare(`${b.code}\0${b.source}\0${b.subject}`);
}
