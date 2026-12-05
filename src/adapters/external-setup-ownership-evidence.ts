import type { OwnershipClaim, OwnershipEvidenceBatch, OwnershipEvidenceDiagnostic,
  OwnershipEvidenceState, OwnershipSourceSnapshot } from "../domain/ownership";

export interface ExternalEvidenceLoadOptions {
  providerAvailable: boolean;
  currentSources: readonly OwnershipSourceSnapshot[];
  supportedProviderVersions?: readonly string[];
  portableSnapshot?: boolean;
}

interface EvidenceDescriptor extends Record<string, unknown> {
  schemaVersion: 1;
  provider: { id: string; version: string };
  observedAt: string;
  claims: readonly Record<string, unknown>[];
  sources: readonly OwnershipSourceSnapshot[];
}

export function loadExternalSetupOwnershipEvidence(
  raw: unknown,
  options: ExternalEvidenceLoadOptions,
): OwnershipEvidenceBatch {
  if (!isRecord(raw) || typeof raw.schemaVersion !== "number") {
    return invalid("unknown", "malformed", "malformed-evidence");
  }
  if (raw.schemaVersion !== 1) {
    return invalid(providerId(raw), "unsupported", "unsupported-schema");
  }
  if (!isDescriptor(raw)) {
    return invalid(providerId(raw), "malformed", "malformed-evidence");
  }
  const { id, version } = raw.provider;
  if (options.supportedProviderVersions
    && !options.supportedProviderVersions.includes(version)) {
    return invalid(id, "unsupported", "unsupported-provider-version", version, raw.observedAt);
  }

  const claims = raw.claims.map((claim) => toClaim(claim, id));
  if (claims.some((claim) => !claim)
    || new Set(claims.map((claim) => claim?.claimId)).size !== claims.length) {
    return invalid(id, "malformed", "malformed-evidence", version, raw.observedAt);
  }
  const activeClaims = (claims as OwnershipClaim[]).sort((a, b) => a.claimId.localeCompare(b.claimId));
  const current = new Map(options.currentSources.map((snapshot) => [snapshot.path, snapshot]));
  const missingAll = raw.sources.length === 0
    || raw.sources.every(({ path }) => !current.has(path));
  if (!options.providerAvailable && options.portableSnapshot && missingAll) {
    return {
      providerId: id,
      providerVersion: version,
      observedAt: raw.observedAt,
      state: "unavailable",
      claims: [],
      portableClaims: activeClaims,
      sources: [...raw.sources].sort((a, b) => a.path.localeCompare(b.path)),
      diagnostics: [diagnostic(id, "provider-unavailable", "warning")],
    };
  }

  const drifted = raw.sources.find((expected) => {
    const actual = current.get(expected.path);
    return !actual || actual.sha256 !== expected.sha256
      || Boolean(expected.identityKey && actual.identityKey !== expected.identityKey);
  });
  const diagnostics: OwnershipEvidenceDiagnostic[] = [];
  if (!options.providerAvailable) {
    diagnostics.push(diagnostic(id, "provider-unavailable", "warning"));
  }
  if (drifted) diagnostics.push(diagnostic(id, "source-drift", "block", drifted.path));
  diagnostics.sort((a, b) => a.code.localeCompare(b.code));
  return {
    providerId: id,
    providerVersion: version,
    observedAt: raw.observedAt,
    state: drifted ? "stale" : "verified",
    claims: activeClaims,
    portableClaims: activeClaims,
    sources: [...raw.sources].sort((a, b) => a.path.localeCompare(b.path)),
    diagnostics,
  };
}

function isDescriptor(value: Record<string, unknown>): value is unknown & EvidenceDescriptor {
  return isRecord(value.provider)
    && typeof value.provider.id === "string"
    && typeof value.provider.version === "string"
    && typeof value.observedAt === "string"
    && !Number.isNaN(Date.parse(value.observedAt))
    && Array.isArray(value.claims)
    && value.claims.every(isRecord)
    && Array.isArray(value.sources)
    && value.sources.every(isSource);
}

function isSource(value: unknown): value is OwnershipSourceSnapshot {
  return isRecord(value)
    && typeof value.path === "string"
    && typeof value.sha256 === "string"
    && (value.identityKey === undefined || typeof value.identityKey === "string");
}

function toClaim(value: Record<string, unknown>, ownerId: string): OwnershipClaim | undefined {
  if (typeof value.claimId !== "string" || typeof value.resourceId !== "string"
    || !Array.isArray(value.ancestorResourceIds)
    || !value.ancestorResourceIds.every((id) => typeof id === "string")) return undefined;
  const base = {
    claimId: value.claimId,
    ownerId,
    resourceId: value.resourceId,
    ancestorResourceIds: value.ancestorResourceIds as string[],
  };
  if (value.mode === "whole-file") return { ...base, mode: "whole-file" };
  if (value.mode === "managed-region" && typeof value.regionId === "string") {
    return { ...base, mode: "managed-region", regionId: value.regionId };
  }
  if (value.mode === "config-entry" && typeof value.selector === "string") {
    return { ...base, mode: "config-entry", selector: value.selector };
  }
  if (value.mode === "directory-subtree" && Array.isArray(value.exactChildResourceIds)
    && value.exactChildResourceIds.every((id) => typeof id === "string")
    && Array.isArray(value.existingChildResourceIds)
    && value.existingChildResourceIds.every((id) => typeof id === "string")) {
    return {
      ...base,
      mode: "directory-subtree",
      exactChildResourceIds: value.exactChildResourceIds as string[],
      existingChildResourceIds: value.existingChildResourceIds as string[],
    };
  }
  return undefined;
}

function invalid(
  providerId: string,
  state: OwnershipEvidenceState,
  code: string,
  providerVersion?: string,
  observedAt = new Date(0).toISOString(),
): OwnershipEvidenceBatch {
  return {
    providerId, providerVersion, observedAt, state,
    claims: [], portableClaims: [], sources: [],
    diagnostics: [diagnostic(providerId, code, "block")],
  };
}

function diagnostic(
  providerId: string,
  code: string,
  severity: "warning" | "block",
  sourcePath?: string,
): OwnershipEvidenceDiagnostic {
  return { providerId, code, severity, ...(sourcePath ? { sourcePath } : {}) };
}

function providerId(value: Record<string, unknown>): string {
  return isRecord(value.provider) && typeof value.provider.id === "string"
    ? value.provider.id
    : "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
