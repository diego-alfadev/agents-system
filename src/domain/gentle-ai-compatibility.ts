// Only releases whose instruction-file ownership was checked against upstream source. 4.0.0, 4.4.x and
// 4.5.x move owned content between files per agent and need per-carrier modelling before they can be listed.
export const SUPPORTED_GENTLE_AI_VERSIONS: readonly string[] = Object.freeze(["2.1.6", "4.1.0", "4.1.1", "4.2.0", "4.3.0", "4.3.1"]);

export type CompatibilityStatus ="compatible" | "incompatible" | "ambiguous";
export type GentleAiProvenanceStatus = "verified" | "missing" | "dirty" | "unverified" | "conflicting";

export interface GentleAiProvenance {
  status: GentleAiProvenanceStatus;
  version?: string;
  releaseCommit?: string;
}

export interface CompatibilityEvidence {
  stateSchema: boolean;
  carrierMapping: boolean;
  markerValidity: boolean;
  scopeAndHashes: boolean;
  v25v26History: boolean;
  rollbackSemantics: boolean;
  contractFingerprint?: string;
  observedContractFingerprint?: string;
}

export interface CompatibilityDecision {
  status: CompatibilityStatus;
  provenance: GentleAiProvenance;
  contractFingerprint?: string;
  gaps: readonly string[];
  pilot: "go" | "no-go";
}

export function assessGentleAiCompatibility(input: { provenance: GentleAiProvenance; evidence: CompatibilityEvidence }): CompatibilityDecision {
  const gaps = evidenceGaps(input.evidence);
  const provenance = input.provenance;
  const versionOnly = provenance.status === "verified" && (!provenance.version || !provenance.releaseCommit);
  const ambiguous = provenance.status === "missing" || provenance.status === "dirty" || provenance.status === "unverified" || versionOnly;
  const status: CompatibilityStatus = ambiguous ? "ambiguous" : provenance.status === "conflicting" || gaps.length > 0 ? "incompatible" : "compatible";
  return { status, provenance, ...(input.evidence.contractFingerprint ? { contractFingerprint: input.evidence.contractFingerprint } : {}), gaps, pilot: status === "compatible" ? "go" : "no-go" };
}

function evidenceGaps(evidence: CompatibilityEvidence): string[] {
  const checks: [string, boolean][] = [
    ["state-schema", evidence.stateSchema], ["carrier-mapping", evidence.carrierMapping], ["marker-validity", evidence.markerValidity],
    ["scope-and-hashes", evidence.scopeAndHashes], ["v2.5-v2.6-history", evidence.v25v26History], ["rollback-semantics", evidence.rollbackSemantics],
  ];
  if (evidence.contractFingerprint !== evidence.observedContractFingerprint) checks.push(["contract-fingerprint", false]);
  return checks.filter(([, passed]) => !passed).map(([gap]) => gap).sort();
}

export type ManagedUpdateOwner = "gentle-ai" | "gentlesmith-overlay" | "user" | "ambiguous";
export interface ManagedUpdateRegion { id: string; owner?: Exclude<ManagedUpdateOwner, "ambiguous">; source: string; sha256: string; }
export interface OwnedManagedUpdateRegion extends Omit<ManagedUpdateRegion, "owner"> { owner: ManagedUpdateOwner; preserved: boolean; }
export type UpstreamCapability = "odd-default" | "explicit-sdd" | "user-owned-rdd" | "configured-tdd" | "work-unit-delivery";

export function classifyManagedUpdateRegions(regions: readonly ManagedUpdateRegion[]): readonly OwnedManagedUpdateRegion[] {
  return regions.map((region) => ({ ...region, owner: region.owner ?? "ambiguous", preserved: region.owner !== "gentlesmith-overlay" }));
}

export function observeUpstreamCapabilities(capabilities: readonly UpstreamCapability[]): readonly { capability: UpstreamCapability; owner: "upstream-observation" }[] {
  return [...new Set(capabilities)].sort().map((capability) => ({ capability, owner: "upstream-observation" }));
}

export interface ManagedUpdateAsset { target: "claude" | "codex" | "antigravity"; scope: "global" | "workspace"; path: string; sha256: string; }
export type ManagedUpdateMarkerText = "<!-- gentle-ai:managed -->" | "<!-- gentlesmith:overlay -->" | "<!-- user:preserved -->";
export type ManagedUpdateMarkerType = "gentle-ai-managed" | "gentlesmith-overlay" | "user-preserved";
export interface ManagedUpdateMarker extends ManagedUpdateAsset { marker: ManagedUpdateMarkerText; }
export interface ManagedUpdateState { path: string; sha256: string; }
export interface CapturedManagedUpdateEvidence {
  provenance: { before: GentleAiProvenance & Record<string, string>; after: GentleAiProvenance & Record<string, string | readonly string[]> };
  assets: readonly ManagedUpdateAsset[];
  markers: readonly ManagedUpdateMarker[];
  state: Readonly<Record<"before" | "after", ManagedUpdateState>>;
  conclusions: readonly string[];
  gaps: readonly string[];
}

export function captureManagedUpdateEvidence(input: CapturedManagedUpdateEvidence): CapturedManagedUpdateEvidence {
  const key = (asset: ManagedUpdateAsset) => `${asset.target}\u0000${asset.scope}\u0000${asset.path}\u0000${asset.sha256}`;
  return { provenance: input.provenance, assets: [...input.assets].sort((a, b) => key(a).localeCompare(key(b))), markers: [...input.markers].sort((a, b) => `${key(a)}\u0000${a.marker}`.localeCompare(`${key(b)}\u0000${b.marker}`)), state: { before: input.state.before, after: input.state.after }, conclusions: [...input.conclusions].sort(), gaps: [...input.gaps].sort() };
}

export function parseManagedUpdateMarker(contents: string): { marker: ManagedUpdateMarkerText; markerType: ManagedUpdateMarkerType } | undefined {
  const marker = contents.match(/<!-- (gentle-ai:managed|gentlesmith:overlay|user:preserved) -->/)?.[0] as ManagedUpdateMarkerText | undefined;
  if (!marker) return undefined;
  const markerTypes: Record<ManagedUpdateMarkerText, ManagedUpdateMarkerType> = { "<!-- gentle-ai:managed -->": "gentle-ai-managed", "<!-- gentlesmith:overlay -->": "gentlesmith-overlay", "<!-- user:preserved -->": "user-preserved" };
  return { marker, markerType: markerTypes[marker] };
}
