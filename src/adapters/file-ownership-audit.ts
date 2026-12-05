import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import type { ImportSourceSnapshot } from "./import-source-file";
import { verifyImportSourceSnapshot } from "./import-source-file";
import { inspectFilesystemIdentity } from "./node-filesystem-identity";
import type { OwnershipClaim } from "../domain/ownership";

export interface ImportOwnershipOverrideReceipt {
  schemaVersion: 1;
  operation: "import-source-assimilation";
  operationId: string;
  claimId: string;
  sourcePath: string;
  sourceIdentity: string;
  sourceSha256: string;
  reason: string;
  authorizedAt: string;
}

export interface AuthorizeImportOwnershipOverrideInput {
  token: string;
  reason: string;
  claim: OwnershipClaim;
  source: ImportSourceSnapshot;
  auditRoot: string;
  trustedRoot: string;
  operationId?: string;
  now?: Date;
  persist?: boolean;
}

export async function authorizeImportOwnershipOverride(
  input: AuthorizeImportOwnershipOverrideInput,
): Promise<{ receipt: ImportOwnershipOverrideReceipt; path?: string }> {
  const match = /^([^@\s]+)@([a-f0-9]{64})$/.exec(input.token);
  if (!match) throw new Error("Ownership override must be <claim-id>@<sha256>.");
  if (input.claim.mode !== "whole-file") throw new Error("Only whole-file import source claims can be overridden.");
  if (match[1] !== input.claim.claimId || match[2] !== input.source.sha256) {
    throw new Error("Ownership override does not match the current claim and source hash.");
  }
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 1000) {
    throw new Error("Ownership override reason must contain 3 to 1000 characters.");
  }
  await verifyImportSourceSnapshot(input.source);
  const operationId = input.operationId ?? randomUUID();
  if (!/^[a-zA-Z0-9._-]+$/.test(operationId)) throw new Error("Invalid ownership override operation id.");
  const receipt: ImportOwnershipOverrideReceipt = {
    schemaVersion: 1,
    operation: "import-source-assimilation",
    operationId,
    claimId: input.claim.claimId,
    sourcePath: input.source.path,
    sourceIdentity: input.source.identityKey,
    sourceSha256: input.source.sha256,
    reason,
    authorizedAt: (input.now ?? new Date()).toISOString(),
  };
  if (input.persist === false) return { receipt };
  return { receipt, path: await writeAuditReceipt(input.auditRoot, input.trustedRoot, operationId, receipt) };
}

/** Adopt reads the interior of our own single region, the one narrow exception to refusing
 * generated output as a source. No user token is needed: the later hash-bound v1 apply is the
 * consent. This receipt records what was read, bound to the file and region digests. */
export interface OwnRegionSourceReadReceipt {
  schemaVersion: 1;
  operation: "own-region-source-read";
  operationId: string;
  claimId: string;
  target: string;
  sourcePath: string;
  sourceIdentity: string;
  sourceSha256: string;
  regionSha256: string;
  regionStart: number;
  regionEnd: number;
  markerSyntax: string;
  previewHash: string;
  draftManifest: string;
  reason: string;
  authorizedAt: string;
}

export async function recordOwnRegionSourceRead(input: {
  target: string; source: ImportSourceSnapshot; regionSha256: string; regionStart: number; regionEnd: number;
  markerSyntax: string; previewHash: string; draftManifest: string; auditRoot: string; trustedRoot: string; now?: Date;
}): Promise<{ receipt: OwnRegionSourceReadReceipt; path: string }> {
  await verifyImportSourceSnapshot(input.source);
  const operationId = `adopt-${input.target}-${input.regionSha256.slice(0, 12)}-${randomUUID()}`;
  if (!/^[a-zA-Z0-9._-]+$/.test(operationId)) throw new Error("Invalid ownership audit operation id.");
  const receipt: OwnRegionSourceReadReceipt = {
    schemaVersion: 1,
    operation: "own-region-source-read",
    operationId,
    claimId: `own-region:${input.regionSha256.slice(0, 16)}`,
    target: input.target,
    sourcePath: input.source.path,
    sourceIdentity: input.source.identityKey,
    sourceSha256: input.source.sha256,
    regionSha256: input.regionSha256,
    regionStart: input.regionStart,
    regionEnd: input.regionEnd,
    markerSyntax: input.markerSyntax,
    previewHash: input.previewHash,
    draftManifest: input.draftManifest,
    reason: "adopt read only the interior of the single Gentlesmith region; foreign regions and unmanaged text were excluded",
    authorizedAt: (input.now ?? new Date()).toISOString(),
  };
  return { receipt, path: await writeAuditReceipt(input.auditRoot, input.trustedRoot, operationId, receipt) };
}

async function writeAuditReceipt(auditRoot: string, trustedRoot: string, operationId: string, receipt: object): Promise<string> {
  await assertSafeAuditPath(auditRoot, trustedRoot);
  await mkdir(auditRoot, { recursive: true, mode: 0o700 });
  const auditStat = await lstat(auditRoot);
  if (!auditStat.isDirectory() || auditStat.isSymbolicLink()) {
    throw new Error(`Unsafe ownership audit directory: ${auditRoot}`);
  }
  await chmod(auditRoot, 0o700);
  const path = join(auditRoot, `${operationId}.json`);
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
  return path;
}

async function assertSafeAuditPath(auditRoot: string, trustedRoot: string): Promise<void> {
  const identity = await inspectFilesystemIdentity({
    lexicalPath: auditRoot,
    home: trustedRoot,
    cwd: trustedRoot,
    caseMode: "unknown",
    allowedRoot: trustedRoot,
  });
  if (identity.blocked || identity.symlinkPaths.length > 0) {
    throw new Error(`Unsafe ownership audit path: ${auditRoot}`);
  }
}
