import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { OwnershipEvidenceProvider } from "../application/ownership-preflight";
import { inspectManagedRegions } from "../domain/managed-regions";
import type {
  OwnershipClaim,
  OwnershipEvidenceBatch,
  OwnershipEvidenceDiagnostic,
  OwnershipEvidenceState,
  OwnershipSourceSnapshot,
} from "../domain/ownership";
import {
  inspectFilesystemIdentity,
  primaryFilesystemResourceKey,
  type FilesystemIdentityInput,
  type FilesystemIdentitySnapshot,
} from "./node-filesystem-identity";
import { createMarkedRegionOwnershipEvidenceProvider } from "./marked-region-ownership-evidence";
import {
  blockingInstalledAgents, fileScopedGentleAiVersion,
  type CompatibilityDecision, type FileScopedGentleAiVersion,
} from "../domain/gentle-ai-compatibility";

export type GentleAiCarrierTarget = "codex" | "gemini-cli" | "claude-code" | "antigravity";
export interface CanonicalLocalManagerCarrier {
  targetId: GentleAiCarrierTarget;
  identityInput: FilesystemIdentityInput;
}

export type GentleAiVersionObservation =
  | { status: "absent" }
  | { status: "present-unverified"; version?: string; sources: readonly OwnershipSourceSnapshot[] }
  | { status: "verified"; version: string; sources: readonly OwnershipSourceSnapshot[];
      provenance?: { status: "verified"; version: string; evidence: "homebrew-install-receipt" } };

export interface LocalManagerOwnershipEvidenceOptions {
  home: string;
  carriers: readonly CanonicalLocalManagerCarrier[];
  gentleAiVersionObserver: () => Promise<GentleAiVersionObservation>;
  gentleAiCompatibilityDecision?: () => Promise<CompatibilityDecision>;
  supportedGentleAiVersions?: readonly string[];
  fileScopedGentleAiVersions?: readonly FileScopedGentleAiVersion[];
  implicatedUnknownAgentIds?: readonly string[];
  synapticCarrierInputs?: readonly FilesystemIdentityInput[];
  synapticSetupPaths?: readonly string[];
  observedAt?: string;
}

interface StableFile {
  kind: "ok";
  content: string;
  source: OwnershipSourceSnapshot;
}
type FileRead = StableFile | { kind: "missing" } | { kind: "invalid" };
export interface GentleAiState {
  installedAgents: string[];
  selectionConfigured: boolean;
  components?: string[];
  persona: string;
}
interface ResolvedCarrier {
  carrier: CanonicalLocalManagerCarrier;
  identity: FilesystemIdentitySnapshot;
  resourceId?: string;
  physicalKey: string;
}

const WHOLE_FILE_TARGETS = new Set<GentleAiCarrierTarget>(["codex", "gemini-cli"]);
const KNOWN_PERSONAS = new Set(["", "gentleman", "gentleman-neutral-artifacts", "neutral", "custom"]);
const PROVIDER_GENTLE_AI = "local:gentle-ai";
const PROVIDER_SYNAPTIC = "local:synaptic";
// Deliberately empty until an independently audited executable digest is pinned.
// A matching version and Homebrew receipt attest an installation, not its behavior.
const AUDITED_CLAUDE_PERSONA_BINARIES: Readonly<Record<string, string>> = Object.freeze({});

export function createLocalManagerOwnershipEvidenceProviders(
  options: LocalManagerOwnershipEvidenceOptions,
): readonly [OwnershipEvidenceProvider, OwnershipEvidenceProvider] {
  const observedAt = options.observedAt ?? new Date().toISOString();
  return [
    provider(PROVIDER_GENTLE_AI, () => collectGentleAi(options, observedAt)),
    createMarkedRegionOwnershipEvidenceProvider({
      providerId: PROVIDER_SYNAPTIC,
      ownerId: "synaptic",
      regionIds: ["synaptic:document", "synaptic:rules"],
      carrierInputs: options.synapticCarrierInputs ?? [],
      inventoryPaths: options.synapticSetupPaths,
      diagnosticPrefix: "synaptic",
      observedAt,
    }),
  ];
}

function provider(
  providerId: string,
  collect: () => Promise<OwnershipEvidenceBatch>,
): OwnershipEvidenceProvider {
  return { providerId, collect, revalidate: async () => collect() };
}

async function collectGentleAi(
  options: LocalManagerOwnershipEvidenceOptions,
  observedAt: string,
): Promise<OwnershipEvidenceBatch> {
  const version = await observeVersion(options.gentleAiVersionObserver);
  const compatibility = await observeCompatibility(options.gentleAiCompatibilityDecision);
  const statePath = join(options.home, ".gentle-ai", "state.json");
  const stateFile = await stableFile(statePath);
  const sources: OwnershipSourceSnapshot[] = version.status === "absent" ? [] : [...version.sources];
  const diagnostics = [...versionDiagnostics(version, options.supportedGentleAiVersions ?? []),
    ...compatibilityDiagnostics(compatibility)];
  const resolved = await Promise.all(options.carriers.map(resolveCarrier));
  if (stateFile.kind === "ok") sources.push(stateFile.source);
  const state = stateFile.kind === "ok" ? parseGentleAiState(stateFile.content) : undefined;
  if (!state) diagnostics.push(diagnostic(
    PROVIDER_GENTLE_AI,
    stateFile.kind === "missing" ? "gentle-ai-state-unavailable"
      : stateFile.kind === "invalid" ? "gentle-ai-state-unreadable" : "gentle-ai-state-malformed",
    "warning", statePath,
  ));
  if (state?.selectionConfigured && state.components === undefined && state.persona !== "custom") {
    diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-components-unavailable", "warning", statePath));
  }

  const installed = [...new Set(state?.installedAgents ?? [])].sort(compareText);
  const unknown = installed.filter((targetId) => !isCarrierTarget(targetId));
  const implicatedUnknown = new Set(options.implicatedUnknownAgentIds ?? []);
  for (const targetId of unknown) {
    diagnostics.push(diagnostic(
      PROVIDER_GENTLE_AI,
      "gentle-ai-agent-unknown",
      "warning",
      targetId,
    ));
  }

  for (const targetId of installed.filter(isCarrierTarget)) {
    const mapped = resolved.filter(({ carrier }) => carrier.targetId === targetId);
    if (mapped.length === 0) {
      diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-carrier-unmapped", "warning", targetId));
    }
  }

  const groups = new Map<string, ResolvedCarrier[]>();
  for (const item of orderedCarriers(resolved)) {
    if (!item.resourceId) {
      diagnostics.push(diagnostic(
        PROVIDER_GENTLE_AI,
        "gentle-ai-carrier-identity-unverifiable",
        "block",
        item.identity.absolutePath,
      ));
      continue;
    }
    if (item.identity.blocked) diagnostics.push(diagnostic(
      PROVIDER_GENTLE_AI, "gentle-ai-carrier-identity-unverifiable", "warning", item.identity.absolutePath,
    ));
    const group = groups.get(item.physicalKey) ?? [];
    group.push(item);
    groups.set(item.physicalKey, group);
  }

  const claims = new Map<string, OwnershipClaim>();
  const personaActive = state?.persona !== "custom" && state !== undefined
    && (!state.selectionConfigured || state.components === undefined || state.components.includes("persona"));
  const personaTargets = new Set(personaActive ? installed.filter(isCarrierTarget) : []);
  const versionSupported = version.status === "verified" && (compatibility
    ? isVerifiedCompatible(compatibility, version.version)
    : (options.supportedGentleAiVersions ?? []).includes(version.version));
  const auditedBinarySha = version.status === "verified"
    ? AUDITED_CLAUDE_PERSONA_BINARIES[version.version] : undefined;
  const personaContractVerified = versionSupported && version.status === "verified"
    && auditedBinarySha !== undefined
    && version.provenance?.status === "verified"
    && version.provenance.version === version.version
    && version.provenance.evidence === "homebrew-install-receipt"
    && version.sources.some(({ path, sha256 }) => basename(path) === "gentle-ai" && sha256 === auditedBinarySha);
  if (state?.persona === "custom" && installed.includes("claude-code") && !personaContractVerified) {
    diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-persona-contract-unverified", "warning", statePath));
  }
  const orphanedPersonaTargets = new Set<GentleAiCarrierTarget>(
    personaContractVerified && state?.persona === "custom"
      && installed.includes("claude-code")
      ? ["claude-code"]
      : [],
  );
  const fileScoped = options.fileScopedGentleAiVersions ?? [];
  // A file-scoped release admits a carrier group only when every carrier in it is declared at an
  // admitted file; the global list and an explicit compatibility decision are unaffected.
  const fileAdmitted = (group: readonly ResolvedCarrier[]) => version.status === "verified" && !compatibility
    && state !== undefined && group.every(({ identity }) => {
      const entry = fileScopedGentleAiVersion(fileScoped, version.version, options.home, identity.absolutePath);
      return entry !== undefined && blockingInstalledAgents(entry, installed).length === 0;
    });
  const implicated = unknown.some((targetId) => implicatedUnknown.has(targetId));
  const conservativeFor = (group: readonly ResolvedCarrier[]) => implicated
    || (version.status !== "absent" && (!state || (!versionSupported && !fileAdmitted(group))));
  for (const group of [...groups.values()].sort(compareCarrierGroups)) {
    await inspectGentleAiCarrier(
      group,
      personaTargets,
      orphanedPersonaTargets,
      conservativeFor(group),
      claims,
      sources,
      diagnostics,
    );
  }

  const unavailable = version.status === "absent" && stateFile.kind === "missing" && claims.size === 0;
  if (version.status === "absent") diagnostics.push(diagnostic(
    PROVIDER_GENTLE_AI,
    unavailable ? "gentle-ai-manager-unavailable" : "gentle-ai-manager-absent",
    "warning", statePath,
  ));

  return evidence(
    PROVIDER_GENTLE_AI,
    observedAt,
    unavailable ? "unavailable" : "verified",
    [...claims.values()],
    sources,
    diagnostics,
    version.status === "absent" ? undefined : version.version,
  );
}

async function inspectGentleAiCarrier(
  group: readonly ResolvedCarrier[],
  personaTargets: ReadonlySet<GentleAiCarrierTarget>,
  orphanedPersonaTargets: ReadonlySet<GentleAiCarrierTarget>,
  conservative: boolean,
  claims: Map<string, OwnershipClaim>,
  sources: OwnershipSourceSnapshot[],
  diagnostics: OwnershipEvidenceDiagnostic[],
): Promise<void> {
  const representative = [...group].sort((a, b) => Number(a.identity.blocked) - Number(b.identity.blocked)
    || compareText(a.identity.absolutePath, b.identity.absolutePath))[0]!;
  const path = representative.identity.canonicalPath;
  const current: FileRead = representative.identity.blocked ? { kind: "invalid" } : await stableFile(path);
  const resourceIds = [...new Set(group.flatMap(({ resourceId }) => resourceId ? [resourceId] : []))]
    .sort(compareText);
  let regions: ReturnType<typeof inspectManagedRegions>["spans"] = [];
  let malformed = false;
  if (current.kind === "ok" && group.every(({ identity }) =>
    identity.exists && (!identity.inodeKey || identity.inodeKey === current.source.identityKey))) {
    sources.push(current.source);
    const inspection = inspectManagedRegions(current.content);
    malformed = inspection.diagnostics.some(({ owner }) => owner === "gentle-ai");
    regions = inspection.spans.filter(({ owner }) => owner === "gentle-ai");
  } else if (conservative || group.some(({ carrier }) => personaTargets.has(carrier.targetId))) {
    diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-carrier-unobserved", "warning", path));
  }
  if (malformed) {
    diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-regions-malformed", "warning", path));
    for (const resourceId of resourceIds) setWholeClaim(claims, resourceId);
    return;
  }
  for (const resourceId of resourceIds) {
    for (const { id: regionId } of regions) {
      setRegionClaim(claims, resourceId, regionId);
    }
  }
  if (
    regions.filter(({ id }) => id === "gentle-ai:persona").length === 1 &&
    group.some(({ carrier }) => orphanedPersonaTargets.has(carrier.targetId))
  ) {
    diagnostics.push(diagnostic(
      PROVIDER_GENTLE_AI,
      "gentle-ai-persona-orphaned",
      "warning",
      path,
    ));
  }

  if (conservative || group.some(({ identity }) => identity.blocked)) {
    for (const resourceId of resourceIds) setWholeClaim(claims, resourceId);
    return;
  }
  const active = group.filter(({ carrier }) => personaTargets.has(carrier.targetId));
  if (active.length === 0) return;
  const hasPersonaRegion = regions.some(({ id }) => id === "gentle-ai:persona");
  for (const resourceId of resourceIds) {
    if (active.some(({ carrier }) => WHOLE_FILE_TARGETS.has(carrier.targetId))) {
      setWholeClaim(claims, resourceId);
    } else {
      setRegionClaim(claims, resourceId, "gentle-ai:persona");
    }
  }
  if (!hasPersonaRegion && active.every(({ carrier }) => !WHOLE_FILE_TARGETS.has(carrier.targetId))) {
    diagnostics.push(diagnostic(
      PROVIDER_GENTLE_AI, "gentle-ai-persona-region-unobserved", "warning", path,
    ));
  }
}

function setWholeClaim(claims: Map<string, OwnershipClaim>, resourceId: string): void {
  const claimId = `gentle-ai:whole:${resourceId}`;
  claims.set(claimId, { claimId, ownerId: "gentle-ai", resourceId, ancestorResourceIds: [], mode: "whole-file" });
}

function setRegionClaim(claims: Map<string, OwnershipClaim>, resourceId: string, regionId: string): void {
  const claimId = `gentle-ai:region:${regionId}:${resourceId}`;
  claims.set(claimId, {
    claimId, ownerId: "gentle-ai", resourceId, ancestorResourceIds: [], mode: "managed-region", regionId,
  });
}

async function resolveCarrier(carrier: CanonicalLocalManagerCarrier): Promise<ResolvedCarrier> {
  const identity = await inspectFilesystemIdentity(carrier.identityInput);
  return {
    carrier,
    identity,
    resourceId: primaryFilesystemResourceKey(identity.resourceKeys),
    physicalKey: identity.inodeKey ?? `path:${identity.comparisonPath}`,
  };
}

async function stableFile(path: string): Promise<FileRead> {
  try {
    const before = await lstat(path);
    if (!before.isFile()) return { kind: "invalid" };
    const bytes = await readFile(path);
    const after = await lstat(path);
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino
      || before.size !== after.size || before.mtimeMs !== after.mtimeMs) return { kind: "invalid" };
    return {
      kind: "ok",
      content: bytes.toString("utf8"),
      source: {
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        identityKey: `inode:${after.dev}:${after.ino}`,
      },
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "invalid" };
  }
}

async function observeVersion(
  observer: () => Promise<GentleAiVersionObservation>,
): Promise<GentleAiVersionObservation> {
  try {
    const value = await observer();
    if (value.status === "absent") return value;
    const sources = dedupeSources(value.sources.filter(validSource));
    if (value.status === "present-unverified" || value.version.length === 0 || sources.length === 0) {
      return { status: "present-unverified", ...(value.version ? { version: value.version } : {}), sources };
    }
    return { ...value, sources };
  } catch {
    return { status: "present-unverified", sources: [] };
  }
}

async function observeCompatibility(
  provider: LocalManagerOwnershipEvidenceOptions["gentleAiCompatibilityDecision"],
): Promise<CompatibilityDecision | undefined> {
  if (!provider) return undefined;
  try {
    const decision = await provider();
    return decision && typeof decision.status === "string" && decision.provenance
      ? decision : undefined;
  } catch {
    return { status: "incompatible", provenance: { status: "unverified" }, gaps: ["compatibility-evidence"], pilot: "no-go" };
  }
}

function compatibilityDiagnostics(
  decision: CompatibilityDecision | undefined,
): OwnershipEvidenceDiagnostic[] {
  if (!decision || decision.status === "compatible" && decision.pilot === "go" && decision.gaps.length === 0) return [];
  return [diagnostic(PROVIDER_GENTLE_AI, `gentle-ai-compatibility-${decision.status}`, "warning")];
}

function isVerifiedCompatible(decision: CompatibilityDecision, version: string): boolean {
  return decision.status === "compatible" && decision.pilot === "go" && decision.gaps.length === 0
    && decision.provenance.status === "verified" && decision.provenance.version === version
    && /^[a-f0-9]{40}$/i.test(decision.provenance.releaseCommit ?? "");
}

function versionDiagnostics(
  version: GentleAiVersionObservation,
  supported: readonly string[],
): OwnershipEvidenceDiagnostic[] {
  if (version.status === "absent") return [];
  if (version.status === "present-unverified") {
    return [diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-version-unverified", "warning", version.sources[0]?.path)];
  }
  return supported.includes(version.version)
    ? []
    : [diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-version-unsupported", "warning", version.sources[0]?.path)];
}

export function parseGentleAiState(content: string): GentleAiState | undefined {
  try {
    const value: unknown = JSON.parse(content);
    if (!isRecord(value)
      || !stringArray(value.installed_agents)
      || (value.selection_configured !== undefined && typeof value.selection_configured !== "boolean")
      || (value.components !== undefined && !stringArray(value.components))
      || (value.persona !== undefined && typeof value.persona !== "string")) return undefined;
    const persona = value.persona ?? "";
    if (!KNOWN_PERSONAS.has(persona)) return undefined;
    return {
      installedAgents: value.installed_agents,
      selectionConfigured: value.selection_configured === true,
      ...(value.components ? { components: value.components } : {}),
      persona,
    };
  } catch {
    return undefined;
  }
}

function evidence(
  providerId: string,
  observedAt: string,
  state: OwnershipEvidenceState,
  claims: readonly OwnershipClaim[],
  sources: readonly OwnershipSourceSnapshot[],
  diagnostics: readonly OwnershipEvidenceDiagnostic[],
  providerVersion?: string,
): OwnershipEvidenceBatch {
  return {
    providerId,
    observedAt,
    state,
    providerVersion,
    claims: [...claims].sort((a, b) => compareText(a.claimId, b.claimId)),
    portableClaims: [],
    sources: dedupeSources(sources),
    diagnostics: dedupeDiagnostics(diagnostics),
  };
}

function stateOf(diagnostics: readonly OwnershipEvidenceDiagnostic[]): OwnershipEvidenceState {
  const blocks = diagnostics.filter(({ severity }) => severity === "block");
  if (blocks.length === 0) return "verified";
  return blocks.some(({ code }) => code.includes("version-") || code === "gentle-ai-agent-unknown")
    ? "unsupported"
    : "malformed";
}

function orderedCarriers(carriers: readonly ResolvedCarrier[]): ResolvedCarrier[] {
  return [...carriers].sort((a, b) => compareText(
    `${a.carrier.targetId}\0${a.physicalKey}\0${a.resourceId}\0${Number(a.identity.blocked)}\0${a.identity.absolutePath}`,
    `${b.carrier.targetId}\0${b.physicalKey}\0${b.resourceId}\0${Number(b.identity.blocked)}\0${b.identity.absolutePath}`,
  ));
}

function dedupeSources(sources: readonly OwnershipSourceSnapshot[]): OwnershipSourceSnapshot[] {
  const result: OwnershipSourceSnapshot[] = [];
  const ordered = [...sources].sort((a, b) => compareText(a.path, b.path)
    || compareText(a.sha256, b.sha256)
    || Number(!a.identityKey) - Number(!b.identityKey)
    || compareText(a.identityKey ?? "", b.identityKey ?? ""));
  for (const source of ordered) {
    if (result.some((item) => item.sha256 === source.sha256 && (item.path === source.path
      || (Boolean(item.identityKey) && item.identityKey === source.identityKey)))) continue;
    result.push(source);
  }
  return result;
}

function dedupeDiagnostics(
  diagnostics: readonly OwnershipEvidenceDiagnostic[],
): OwnershipEvidenceDiagnostic[] {
  const result = new Map<string, OwnershipEvidenceDiagnostic>();
  for (const item of diagnostics) {
    result.set(`${item.code}\0${item.severity}\0${item.sourcePath ?? ""}`, item);
  }
  return [...result.values()].sort((a, b) => compareText(
    `${a.code}\0${a.sourcePath ?? ""}`,
    `${b.code}\0${b.sourcePath ?? ""}`,
  ));
}

function diagnostic(
  providerId: string,
  code: string,
  severity: "warning" | "block",
  sourcePath?: string,
): OwnershipEvidenceDiagnostic {
  return { providerId, code, severity, ...(sourcePath ? { sourcePath } : {}) };
}

function compareCarrierGroups(left: readonly ResolvedCarrier[], right: readonly ResolvedCarrier[]): number {
  return compareText(left[0]?.physicalKey ?? "", right[0]?.physicalKey ?? "");
}

function validSource(value: OwnershipSourceSnapshot): boolean {
  return typeof value.path === "string" && value.path.length > 0
    && typeof value.sha256 === "string" && value.sha256.length > 0;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isCarrierTarget(value: string): value is GentleAiCarrierTarget {
  return value === "codex" || value === "gemini-cli" || value === "claude-code" || value === "antigravity";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Narrows manager evidence to what can affect a write to `written`: it drops the claims,
 * file snapshots and diagnostics that belong only to other carrier files (another agent's
 * instruction file), and keeps everything else — the manager version and state sources, every
 * diagnostic without a path, the batch state, and anything about `written` itself. Blocking
 * evidence is unaffected: preflight decides on the full batches before this narrowing. */
export function scopeManagerEvidenceToWrite<Batch extends Omit<OwnershipEvidenceBatch, "observedAt">>(
  evidence: readonly Batch[],
  written: readonly FilesystemIdentitySnapshot[],
  carriers: readonly FilesystemIdentitySnapshot[],
): Batch[] {
  const own = new Set(written.flatMap(({ resourceKeys }) => resourceKeys));
  const foreign = carriers.filter(({ resourceKeys }) => !resourceKeys.some((key) => own.has(key)));
  const keys = new Set(foreign.flatMap(({ resourceKeys }) => resourceKeys));
  const paths = new Set(foreign.flatMap(({ absolutePath, canonicalPath }) => [absolutePath, canonicalPath]));
  return evidence.map((batch) => ({
    ...batch,
    claims: batch.claims.filter(({ resourceId }) => !keys.has(resourceId)),
    sources: batch.sources.filter(({ path, identityKey }) => !paths.has(path) && !(identityKey && keys.has(identityKey))),
    diagnostics: batch.diagnostics.filter(({ sourcePath }) => !sourcePath || !paths.has(sourcePath)),
  }));
}
