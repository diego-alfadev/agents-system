import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, normalize } from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";
import { classifyOwnershipCollisions, type OwnershipClaim, type OwnershipEvidenceBatch } from "./ownership";
import { inspectManagedRegions, inspectManagedRegionBytes, spliceGentlesmithBytes } from "./managed-regions";

/** Pure operation proof. The caller must supply a freshly inspected filesystem identity and re-run under its write lock. */
export interface WriteFootprintIdentity {
  canonicalPath: string;
  exists: boolean;
  blocked: boolean;
  inodeKey?: string;
  resourceKeys: readonly string[];
}

export type WriteFootprintIntent =
  | { kind: "own-managed-splice"; placement: "prepend" | "append"; block: Uint8Array }
  /** A declared path is not a private-root attestation. This intent remains blocked until integration can prove ownership. */
  | { kind: "private-target-binding"; declaredTargetsRoot: string; targetName: string;
      oldProfile: string; newProfile: string }
  | { kind: "manual-span-delete"; selection:
      | { kind: "unmarked"; start: number; end: number }
      | { kind: "managed-region"; markerId: string; start: number; end: number } }
  | { kind: "external-manager-persona-retire"; managerId: string; markerId: string }
  | { kind: "whole-file-replace" };

export interface WriteFootprintInput {
  phase: "preview" | "apply";
  identity: WriteFootprintIdentity;
  source: Uint8Array;
  final: Uint8Array;
  evidence: readonly OwnershipEvidenceBatch[];
  intent: WriteFootprintIntent;
  reviewedProofSha256?: string;
  selectedByteConfirmationSha256?: string;
}

export interface WriteFootprintProof {
  kind: WriteFootprintIntent["kind"];
  canonicalPath: string;
  inodeKey?: string;
  sourceSha256: string;
  finalSha256: string;
  selectedSha256?: string;
  sha256: string;
}

export type WriteFootprintDecision =
  | { status: "allow"; proof: WriteFootprintProof; warnings: readonly string[] }
  | { status: "block"; reason: string };

const deny = (reason: string): WriteFootprintDecision => ({ status: "block", reason });
const digest = (value: Uint8Array | string): string => createHash("sha256").update(value).digest("hex");
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

export function proveWriteFootprint(input: WriteFootprintInput): WriteFootprintDecision {
  const { identity, intent } = input;
  if (!isAbsolute(identity.canonicalPath) || identity.canonicalPath !== normalize(identity.canonicalPath)
    || identity.blocked || identity.resourceKeys.length === 0
    || (identity.exists && (!identity.inodeKey || !identity.resourceKeys.includes(identity.inodeKey)))
    || (!identity.exists && (identity.inodeKey !== undefined || input.source.byteLength !== 0))) {
    return deny("canonical-source-identity-unverified");
  }
  if (new Set(input.evidence.map(({ providerId }) => providerId)).size !== input.evidence.length
    || input.evidence.some(({ state, diagnostics }) => state === "stale" || state === "malformed" || state === "unsupported"
      || diagnostics.some(({ severity }) => severity === "block"))) {
    return deny("ownership-evidence-invalid");
  }

  // Unknown manager absence is never a negative ownership claim. Only the exact positive
  // footprint below can permit an own-region splice or explicitly selected human edit.
  let selectedSha256: string | undefined;
  let intentBinding: Record<string, unknown>;
  if (intent.kind === "own-managed-splice") {
    const payload = decode(intent.block);
    if (payload === undefined) return deny("invalid-utf8");
    const beforeRegions = inspectManagedRegionBytes(input.source);
    const afterRegions = inspectManagedRegionBytes(input.final);
    const blockRegions = inspectManagedRegions(payload);
    const ownBefore = beforeRegions.spans.filter(({ owner }) => owner === "gentlesmith");
    const ownAfter = afterRegions.spans.filter(({ owner }) => owner === "gentlesmith");
    const onlyBlock = blockRegions.spans[0];
    if ([beforeRegions, afterRegions, blockRegions].some(({ classification }) => classification === "malformed")
      || ownBefore.length > 1 || ownAfter.length !== 1 || blockRegions.spans.length !== 1
      || !onlyBlock || onlyBlock.owner !== "gentlesmith" || onlyBlock.id !== "gentlesmith:document"
      || onlyBlock.syntax !== "gentlesmith-canonical" || onlyBlock.depth !== 0
      || onlyBlock.range.utf8Start !== 0 || onlyBlock.range.utf8End !== intent.block.byteLength) {
      return deny("managed-region-footprint-invalid");
    }
    const expected = spliceGentlesmithBytes(input.source, beforeRegions, intent.block, intent.placement).bytes;
    if (!sameBytes(expected, input.final)) return deny("foreign-byte-change");
    if (intersectingObservedClaim(input.evidence, identity)) return deny("observed-ownership-intersection");
    intentBinding = { placement: intent.placement, blockSha256: digest(intent.block) };
  } else if (intent.kind === "private-target-binding") {
    if (!identity.exists || !isAbsolute(intent.declaredTargetsRoot)
      || intent.declaredTargetsRoot !== normalize(intent.declaredTargetsRoot)
      || dirname(identity.canonicalPath) !== intent.declaredTargetsRoot
      || basename(identity.canonicalPath) !== `${intent.targetName}.yaml`
      || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(intent.targetName)
      || intent.oldProfile === intent.newProfile
      || intersectingObservedClaim(input.evidence, identity, "whole-file")) {
      return deny("private-target-binding-unverified");
    }
    const before = decode(input.source);
    const after = decode(input.final);
    if (before === undefined || after === undefined || !exactProfileScalarEdit(before, after,
      intent.oldProfile, intent.newProfile)) return deny("private-target-binding-not-exact");
    // Scalar footprint is necessary but not sufficient: a caller-supplied root path does not
    // establish that this is Gentlesmith's private installed-target directory.
    return deny("private-target-root-attestation-required");
  } else if (intent.kind === "manual-span-delete") {
    if (!identity.exists) return deny("manual-source-missing");
    const inspected = inspectManagedRegionBytes(input.source);
    const finalInspected = inspectManagedRegionBytes(input.final);
    if (inspected.classification === "malformed" || finalInspected.classification === "malformed") {
      return deny("managed-region-footprint-invalid");
    }
    const { start, end } = intent.selection;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start
      || end > input.source.byteLength) return deny("selected-span-invalid");
    if (intent.selection.kind === "managed-region") {
      const markerId = intent.selection.markerId;
      const selected = inspected.spans.filter(({ id, depth, range }) =>
        id === markerId && depth === 0 && range.utf8Start === start && range.utf8End === end);
      if (selected.length !== 1 || inspected.spans.some(({ range }) =>
        range.utf8Start >= start && range.utf8End <= end &&
        (range.utf8Start !== start || range.utf8End !== end))) return deny("selected-managed-span-unverified");
    } else if (inspected.spans.some(({ range }) => start < range.utf8End && end > range.utf8Start)
      || inspected.markers.some(({ range }) => start < range.utf8End && end > range.utf8Start)) {
      return deny("selected-span-overlaps-managed-region");
    }
    const expected = Buffer.concat([Buffer.from(input.source.subarray(0, start)),
      Buffer.from(input.source.subarray(end))]);
    if (!sameBytes(expected, input.final)) return deny("foreign-byte-change");
    selectedSha256 = digest(input.source.subarray(start, end));
    if (input.phase === "apply" && input.selectedByteConfirmationSha256 !== selectedSha256) {
      return deny("selected-byte-confirmation-required");
    }
    intentBinding = { selection: intent.selection, selectedSha256 };
  } else if (intent.kind === "external-manager-persona-retire") {
    // There is no independently authenticated executable/behavior attestation in the current
    // domain contract. A marker, version, empty claims, or user preview cannot substitute one.
    return deny("manager-attestation-unavailable");
  } else {
    return deny("whole-file-authority-unavailable");
  }

  const proofBase = { version: 1, kind: intent.kind, canonicalPath: identity.canonicalPath,
    exists: identity.exists, inodeKey: identity.inodeKey, resourceKeys: [...identity.resourceKeys].sort(),
    sourceSha256: digest(input.source), finalSha256: digest(input.final),
    selectedSha256, intent: intentBinding, evidence: evidenceBinding(input.evidence) };
  const sha256 = digest(JSON.stringify(proofBase));
  if (input.phase === "apply" && input.reviewedProofSha256 !== sha256) return deny("reviewed-proof-drift");
  return { status: "allow", proof: { kind: intent.kind, canonicalPath: identity.canonicalPath,
    ...(identity.inodeKey ? { inodeKey: identity.inodeKey } : {}),
    sourceSha256: proofBase.sourceSha256, finalSha256: proofBase.finalSha256,
    ...(selectedSha256 ? { selectedSha256 } : {}), sha256 },
    warnings: input.evidence.filter(({ state }) => state === "unavailable")
      .map(({ providerId }) => `evidence-unavailable:${providerId}`).sort() };
}

function decode(bytes: Uint8Array): string | undefined {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return undefined; }
}

function intersectingObservedClaim(evidence: readonly OwnershipEvidenceBatch[], identity: WriteFootprintIdentity,
  mode: "managed-region" | "whole-file" = "managed-region"): boolean {
  const resourceId = identity.inodeKey ?? identity.resourceKeys[0]!;
  // A directory claim without a verified negative coverage boundary cannot prove it excludes
  // this file, even when its own resource key is different from the file's key.
  if (evidence.some(({ claims }) => claims.some(({ mode }) => mode === "directory-subtree"))) return true;
  const planned: OwnershipClaim = mode === "managed-region"
    ? { claimId: "planned-own-splice", ownerId: "gentlesmith", resourceId, ancestorResourceIds: [],
        mode, regionId: "gentlesmith:document" }
    : { claimId: "planned-private-binding", ownerId: "gentlesmith", resourceId,
        ancestorResourceIds: [], mode };
  const observed = evidence.flatMap(({ claims }) => claims.map((claim) => {
    const observedResourceId = identity.resourceKeys.includes(claim.resourceId) ? resourceId : claim.resourceId;
    return { ...claim, resourceId: observedResourceId,
      ownerId: "observed-external" };
  }));
  return classifyOwnershipCollisions([planned, ...observed]).outcome === "block";
}

export function exactProfileScalarEdit(before: string, after: string, oldProfile: string, newProfile: string): boolean {
  const first = parseDocument(before);
  const second = parseDocument(after);
  if (first.errors.length || second.errors.length || !isMap(first.contents) || !isMap(second.contents)
    || first.get("profile") !== oldProfile || second.get("profile") !== newProfile) return false;
  const oldNode = first.get("profile", true);
  const newNode = second.get("profile", true);
  if (!isScalar(oldNode) || !isScalar(newNode) || !oldNode.range || !newNode.range) return false;
  const oldStart = oldNode.range[0], oldEnd = oldNode.range[1];
  const newStart = newNode.range[0], newEnd = newNode.range[1];
  return before.slice(0, oldStart) === after.slice(0, newStart)
    && before.slice(oldEnd) === after.slice(newEnd);
}

function evidenceBinding(batches: readonly OwnershipEvidenceBatch[]): unknown[] {
  return batches.map(({ providerId, providerVersion, state, claims, sources, diagnostics }) => ({
    providerId, providerVersion, state,
    claims: claims.map((claim) => JSON.stringify(claim)).sort(),
    sources: sources.map((source) => JSON.stringify(source)).sort(),
    diagnostics: diagnostics.map((diagnostic) => JSON.stringify(diagnostic)).sort(),
  })).sort((a, b) => a.providerId.localeCompare(b.providerId));
}
