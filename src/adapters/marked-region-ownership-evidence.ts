import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import type { OwnershipEvidenceProvider } from "../application/ownership-preflight";
import { inspectManagedRegions, type ManagedOwner } from "../domain/managed-regions";
import type {
  OwnershipClaim,
  OwnershipEvidenceBatch,
  OwnershipEvidenceDiagnostic,
  OwnershipSourceSnapshot,
} from "../domain/ownership";
import {
  inspectFilesystemIdentity,
  primaryFilesystemResourceKey,
  type FilesystemIdentityInput,
} from "./node-filesystem-identity";

export interface MarkedRegionOwnershipEvidenceOptions {
  providerId: string;
  ownerId: ManagedOwner;
  regionIds: readonly string[];
  carrierInputs: readonly FilesystemIdentityInput[];
  diagnosticPrefix: string;
  inventoryPaths?: readonly string[];
  observedAt?: string;
}

type StableFile =
  | { kind: "ok"; content: string; source: OwnershipSourceSnapshot }
  | { kind: "missing" }
  | { kind: "invalid" };

export function createMarkedRegionOwnershipEvidenceProvider(
  options: MarkedRegionOwnershipEvidenceOptions,
): OwnershipEvidenceProvider {
  const stableOptions = { ...options, observedAt: options.observedAt ?? new Date().toISOString() };
  const collect = () => collectMarkedRegionEvidence(stableOptions);
  return { providerId: options.providerId, collect, revalidate: collect };
}

async function collectMarkedRegionEvidence(
  options: MarkedRegionOwnershipEvidenceOptions,
): Promise<OwnershipEvidenceBatch> {
  const claims = new Map<string, OwnershipClaim>();
  const diagnostics: OwnershipEvidenceDiagnostic[] = [];
  const sources: OwnershipSourceSnapshot[] = [];
  const acceptedRegions = new Set(options.regionIds);
  const seenResources = new Set<string>();

  for (const input of [...options.carrierInputs].sort((a, b) =>
    a.lexicalPath.localeCompare(b.lexicalPath))) {
    const identity = await inspectFilesystemIdentity(input);
    const resourceId = primaryFilesystemResourceKey(identity.resourceKeys);
    if (identity.blocked || !resourceId) {
      diagnostics.push(diagnostic(options, "carrier-identity-unverifiable", "block", identity.absolutePath));
      continue;
    }
    if (seenResources.has(resourceId)) continue;
    seenResources.add(resourceId);

    const current = await stableFile(identity.canonicalPath, resourceId, identity.inodeKey);
    if (current.kind === "missing") continue;
    if (current.kind === "invalid") {
      diagnostics.push(diagnostic(options, "carrier-unreadable", "block", identity.canonicalPath));
      continue;
    }
    sources.push(current.source);
    const inspection = inspectManagedRegions(current.content);
    const ownedMarkerObserved = inspection.markers.some(({ owner }) => owner === options.ownerId);
    const ownerMalformed = inspection.diagnostics.some(({ owner }) => owner === options.ownerId);

    if (ownerMalformed || (ownedMarkerObserved && inspection.classification === "malformed")) {
      diagnostics.push(diagnostic(options, "region-malformed", "block", identity.canonicalPath));
      continue;
    }
    for (const span of inspection.spans) {
      if (span.owner !== options.ownerId || !acceptedRegions.has(span.id)) continue;
      const claimId = `${options.ownerId}:region:${span.id}:${resourceId}`;
      claims.set(claimId, {
        claimId,
        ownerId: options.ownerId,
        resourceId,
        ancestorResourceIds: [],
        mode: "managed-region",
        regionId: span.id,
      });
    }
  }

  for (const path of [...new Set(options.inventoryPaths ?? [])].sort()) {
    const current = await stableFile(path);
    if (current.kind === "ok") {
      sources.push(current.source);
      diagnostics.push(diagnostic(options, "setup-inventory-unparsed", "warning", path));
    } else {
      diagnostics.push(diagnostic(options, "setup-unreadable", "warning", path));
    }
  }

  if (options.carrierInputs.length === 0 && (options.inventoryPaths?.length ?? 0) === 0) {
    diagnostics.push(diagnostic(options, "evidence-unavailable", "warning"));
  }
  const blocked = diagnostics.some(({ severity }) => severity === "block");
  return {
    providerId: options.providerId,
    observedAt: options.observedAt ?? new Date().toISOString(),
    state: blocked ? "malformed" : options.carrierInputs.length === 0
      && (options.inventoryPaths?.length ?? 0) === 0 ? "unavailable" : "verified",
    claims: [...claims.values()].sort((a, b) => a.claimId.localeCompare(b.claimId)),
    portableClaims: [],
    sources: dedupeSources(sources),
    diagnostics: diagnostics.sort((a, b) => `${a.code}\0${a.sourcePath ?? ""}`
      .localeCompare(`${b.code}\0${b.sourcePath ?? ""}`)),
  };
}

async function stableFile(path: string, identityKey?: string, expectedInode?: string): Promise<StableFile> {
  try {
    const before = await lstat(path);
    if (!before.isFile()) return { kind: "invalid" };
    const bytes = await readFile(path);
    const after = await lstat(path);
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino
      || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs) return { kind: "invalid" };
    if (expectedInode && expectedInode !== `inode:${after.dev}:${after.ino}`) return { kind: "invalid" };
    return {
      kind: "ok",
      content: bytes.toString("utf8"),
      source: {
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        identityKey: identityKey ?? `inode:${after.dev}:${after.ino}`,
      },
    };
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
      ? { kind: "missing" }
      : { kind: "invalid" };
  }
}

function diagnostic(
  options: MarkedRegionOwnershipEvidenceOptions,
  suffix: string,
  severity: "warning" | "block",
  sourcePath?: string,
): OwnershipEvidenceDiagnostic {
  return {
    providerId: options.providerId,
    code: `${options.diagnosticPrefix}-${suffix}`,
    severity,
    ...(sourcePath ? { sourcePath } : {}),
  };
}

function dedupeSources(sources: readonly OwnershipSourceSnapshot[]): OwnershipSourceSnapshot[] {
  return [...new Map(sources.map((source) => [
    `${source.path}\0${source.sha256}\0${source.identityKey ?? ""}`,
    source,
  ])).values()].sort((a, b) => `${a.path}\0${a.sha256}`.localeCompare(`${b.path}\0${b.sha256}`));
}
