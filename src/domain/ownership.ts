export type OwnershipMode =
  | "whole-file"
  | "managed-region"
  | "directory-subtree"
  | "config-entry";

interface OwnershipClaimBase {
  claimId: string;
  ownerId: string;
  resourceId: string;
  ancestorResourceIds: readonly string[];
}

export interface WholeFileClaim extends OwnershipClaimBase {
  mode: "whole-file";
}

export interface ManagedRegionClaim extends OwnershipClaimBase {
  mode: "managed-region";
  regionId: string;
}

export interface DirectorySubtreeClaim extends OwnershipClaimBase {
  mode: "directory-subtree";
  exactChildResourceIds: readonly string[];
  existingChildResourceIds: readonly string[];
}

export interface ConfigEntryClaim extends OwnershipClaimBase {
  mode: "config-entry";
  selector: string;
}

export type OwnershipClaim =
  | WholeFileClaim
  | ManagedRegionClaim
  | DirectorySubtreeClaim
  | ConfigEntryClaim;

export type OwnershipOutcome = "allow" | "warn" | "block";
export type OwnershipFindingSeverity = "warning" | "block";
export type OwnershipFindingKind =
  | "whole-file-intersection"
  | "managed-region-intersection"
  | "subtree-intersection"
  | "unowned-subtree-child"
  | "config-entry-selector-intersection"
  | "config-entry-policy-deferred"
  | "unknown-scope-intersection";

export interface OwnershipFinding {
  severity: OwnershipFindingSeverity;
  kind: OwnershipFindingKind;
  claimIds: readonly string[];
  resourceIds: readonly string[];
}

export interface OwnershipDecision {
  outcome: OwnershipOutcome;
  findings: readonly OwnershipFinding[];
}

export type OwnershipEvidenceState = "verified" | "stale" | "malformed"
  | "unsupported" | "unavailable";

export interface OwnershipSourceSnapshot {
  path: string;
  sha256: string;
  identityKey?: string;
}

export interface OwnershipEvidenceDiagnostic {
  code: string;
  severity: "warning" | "block";
  providerId: string;
  sourcePath?: string;
}

export interface OwnershipEvidenceBatch {
  providerId: string;
  providerVersion?: string;
  observedAt: string;
  state: OwnershipEvidenceState;
  claims: readonly OwnershipClaim[];
  portableClaims: readonly OwnershipClaim[];
  sources: readonly OwnershipSourceSnapshot[];
  diagnostics: readonly OwnershipEvidenceDiagnostic[];
}

type ResourceRelation = "same" | "ancestor" | "descendant" | "disjoint";

export function classifyOwnershipCollisions(
  claims: readonly OwnershipClaim[],
): OwnershipDecision {
  const orderedClaims = [...claims].sort(compareClaims);
  const findings = orderedClaims.flatMap(findUnownedSubtreeChildren);

  for (let leftIndex = 0; leftIndex < orderedClaims.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < orderedClaims.length; rightIndex += 1) {
      const finding = classifyPair(
        orderedClaims[leftIndex]!,
        orderedClaims[rightIndex]!,
      );
      if (finding) findings.push(finding);
    }
  }

  findings.sort(compareFindings);

  return {
    outcome: findings.some((finding) => finding.severity === "block")
      ? "block"
      : findings.length > 0
        ? "warn"
        : "allow",
    findings,
  };
}

function classifyPair(
  left: OwnershipClaim,
  right: OwnershipClaim,
): OwnershipFinding | undefined {
  if (left.ownerId === right.ownerId) return undefined;

  const relation = resourceRelation(left, right);
  if (relation === "disjoint") return undefined;

  if (left.mode === "directory-subtree" || right.mode === "directory-subtree") {
    return pairFinding("block", "subtree-intersection", left, right);
  }

  if (relation !== "same") return undefined;

  if (left.mode === "whole-file" || right.mode === "whole-file") {
    return pairFinding("block", "whole-file-intersection", left, right);
  }

  if (left.mode === "managed-region" && right.mode === "managed-region") {
    return left.regionId === right.regionId
      ? pairFinding("block", "managed-region-intersection", left, right)
      : undefined;
  }

  if (left.mode === "config-entry" && right.mode === "config-entry") {
    return left.selector === right.selector
      ? pairFinding("block", "config-entry-selector-intersection", left, right)
      : pairFinding("warning", "config-entry-policy-deferred", left, right);
  }

  return pairFinding("block", "unknown-scope-intersection", left, right);
}

function findUnownedSubtreeChildren(claim: OwnershipClaim): OwnershipFinding[] {
  if (claim.mode !== "directory-subtree") return [];

  const claimedChildren = new Set(claim.exactChildResourceIds);
  return [...new Set(claim.existingChildResourceIds)]
    .filter((resourceId) => !claimedChildren.has(resourceId))
    .sort(compareText)
    .map((resourceId) => ({
      severity: "block",
      kind: "unowned-subtree-child",
      claimIds: [claim.claimId],
      resourceIds: [resourceId],
    }));
}

function resourceRelation(left: OwnershipClaim, right: OwnershipClaim): ResourceRelation {
  if (left.resourceId === right.resourceId) return "same";
  if (right.ancestorResourceIds.includes(left.resourceId)) return "ancestor";
  if (left.ancestorResourceIds.includes(right.resourceId)) return "descendant";
  return "disjoint";
}

function pairFinding(
  severity: OwnershipFindingSeverity,
  kind: OwnershipFindingKind,
  left: OwnershipClaim,
  right: OwnershipClaim,
): OwnershipFinding {
  return {
    severity,
    kind,
    claimIds: [left.claimId, right.claimId],
    resourceIds: [...new Set([left.resourceId, right.resourceId])].sort(compareText),
  };
}

function compareClaims(left: OwnershipClaim, right: OwnershipClaim): number {
  return compareText(
    [left.claimId, left.ownerId, left.resourceId, left.mode].join("\u0000"),
    [right.claimId, right.ownerId, right.resourceId, right.mode].join("\u0000"),
  );
}

function compareFindings(left: OwnershipFinding, right: OwnershipFinding): number {
  return compareText(
    [left.claimIds.join("\u0000"), left.kind, left.resourceIds.join("\u0000")].join("\u0001"),
    [right.claimIds.join("\u0000"), right.kind, right.resourceIds.join("\u0000")].join("\u0001"),
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
