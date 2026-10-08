export type CompatibilityStatus = "compatible" | "incompatible" | "ambiguous";
export type GentleAiProvenanceStatus = "verified" | "missing" | "dirty" | "unverified" | "conflicting";

export interface GentleAiProvenance {
  status: GentleAiProvenanceStatus;
  version?: string;
  releaseCommit?: string;
}

export interface CompatibilityDecision {
  status: CompatibilityStatus;
  provenance: GentleAiProvenance;
  contractFingerprint?: string;
  gaps: readonly string[];
  pilot: "go" | "no-go";
}
