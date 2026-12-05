import {
  classifyManagedUpdateRegions,
  observeUpstreamCapabilities,
  type CompatibilityDecision,
  type ManagedUpdateRegion,
  type UpstreamCapability,
} from "../domain/gentle-ai-compatibility";

export interface ManagedUpdateAssessmentInput {
  compatibility: CompatibilityDecision;
  regions: readonly ManagedUpdateRegion[];
  upstreamCapabilities: readonly UpstreamCapability[];
  preview: {
    sourceSha256: string;
    previewSha256: string;
    collisions: readonly string[];
    backupSet: readonly string[];
    restoreBoundary: string;
  };
  evidence: { completeSnapshots: boolean; rollbackSemantics: boolean; sourceSha256: string };
}

export interface ManagedUpdateAssessment {
  compatibility: CompatibilityDecision;
  regions: ReturnType<typeof classifyManagedUpdateRegions>;
  upstreamObservations: ReturnType<typeof observeUpstreamCapabilities>;
  preview: ManagedUpdateAssessmentInput["preview"] & { readOnly: true; backupSet: readonly string[] };
  gaps: readonly string[];
  pilot: "go" | "no-go";
}

/** Produces a deterministic preview only; this function never reads or writes the host filesystem. */
export function assessGentleAiManagedUpdate(input: ManagedUpdateAssessmentInput): ManagedUpdateAssessment {
  const gaps = new Set(input.compatibility.gaps);
  if (!validCompatibility(input.compatibility)) gaps.add("compatibility-provenance");
  if (!input.evidence.completeSnapshots) gaps.add("snapshot-completeness");
  if (!input.evidence.rollbackSemantics) gaps.add("rollback-semantics");
  const regions = classifyManagedUpdateRegions(input.regions).toSorted(compareRegions);
  if (new Set(regions.map(({ owner }) => owner)).size !== 4) gaps.add("four-way-ownership");
  if (regions.some((region) => !validRegionEvidence(region))) gaps.add("region-evidence-completeness");
  if (!validHash(input.preview.sourceSha256) || !validHash(input.preview.previewSha256)
    || input.evidence.sourceSha256 !== input.preview.sourceSha256) {
    gaps.add("preview-hashes");
  }
  if (input.preview.collisions.length > 0) gaps.add("ownership-collisions");
  if (!input.preview.restoreBoundary.trim() || input.preview.backupSet.length === 0) {
    gaps.add("backup-restore-boundary");
  }
  const orderedGaps = [...gaps].sort();
  const pilot = validCompatibility(input.compatibility) && orderedGaps.length === 0 ? "go" : "no-go";
  return {
    compatibility: input.compatibility,
    regions,
    upstreamObservations: observeUpstreamCapabilities(input.upstreamCapabilities),
    preview: {
      ...input.preview,
      collisions: [...input.preview.collisions].sort(),
      backupSet: [...new Set(input.preview.backupSet)].sort(),
      readOnly: true,
    },
    gaps: orderedGaps,
    pilot,
  };
}

function validHash(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value);
}

function validRegionEvidence(region: Pick<ManagedUpdateRegion, "id" | "source" | "sha256">): boolean {
  return Boolean(region.id.trim()) && Boolean(region.source.trim()) && validHash(region.sha256);
}

function validCompatibility(decision: CompatibilityDecision): boolean {
  return decision.status === "compatible" && decision.pilot === "go" && decision.gaps.length === 0
    && decision.provenance.status === "verified" && Boolean(decision.provenance.version?.trim())
    && /^[a-f0-9]{40}$/i.test(decision.provenance.releaseCommit ?? "");
}

function compareRegions(
  left: ReturnType<typeof classifyManagedUpdateRegions>[number],
  right: ReturnType<typeof classifyManagedUpdateRegions>[number],
): number {
  return [left.owner, left.id, left.source, left.sha256].join("\0")
    .localeCompare([right.owner, right.id, right.source, right.sha256].join("\0"));
}
