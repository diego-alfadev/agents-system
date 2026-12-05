import { link } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readdir, readFile, mkdir, rename, rm, unlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { readTargetRegistration, transitionTargetRegistration, withTargetRegistrationLock, withTargetRegistrationRecoveryLock } from "./target-registration";
import { inspectFilesystemIdentity } from "../adapters/node-filesystem-identity";
import { assertDestinationLinkUnchanged, isDestinationLinkBinding, type DestinationLinkBinding } from "../adapters/destination-link";


import { snapshotRegular, type Snapshot } from "../adapters/regular-file-snapshot";
export { snapshotRegular } from "../adapters/regular-file-snapshot";

export function signature(file: Snapshot) {
  return { path: file.path, exists: file.exists, sha256: digest(file.bytes), mode: file.mode, dev: file.dev, ino: file.ino, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs };
}
function digest(value: Buffer | string): string { return createHash("sha256").update(value).digest("hex"); }

export function previewHash(files: readonly Snapshot[], intent: ProfileV1Intent): string {
  return digest(JSON.stringify({ version: 1, files: files.map(signature), intent: { ...intent, finalContent: digest(profileV1FinalBytes(intent)), binding: digest(intent.binding) } }));
}

async function syncDir(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
async function ensurePrivateDirectory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); await syncDir(dirname(path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Unsafe Profile v1 transaction directory: ${path}`);
}
async function durableWrite(path: string, bytes: Buffer, mode: number): Promise<void> {
  const handle = await open(path, "wx", mode);
  try { await handle.writeFile(bytes); await handle.chmod(mode); await handle.sync(); } finally { await handle.close(); }
}
async function atomicReplace(path: string, bytes: Buffer, mode: number, beforeRename?: () => Promise<void>): Promise<Snapshot> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.gentlesmith-v1-${randomUUID()}.tmp`);
  try {
    await durableWrite(temporary, bytes, mode);
    const prepared = await snapshotRegular(temporary);
    await beforeRename?.();
    await rename(temporary, path);
    await syncDir(dirname(path));
    const written = await snapshotRegular(path);
    if (written.dev !== prepared.dev || written.ino !== prepared.ino || !written.bytes.equals(bytes) || written.mode !== mode) {
      throw new Error(`Profile v1 replacement identity was displaced: ${path}`);
    }
    return written;
  } finally { await rm(temporary, { force: true }); }
}
async function restore(snapshot: Snapshot): Promise<Snapshot> {
  if (snapshot.exists) return atomicReplace(snapshot.path, snapshot.bytes, snapshot.mode);
  else {
    try { await unlink(snapshot.path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await syncDir(dirname(snapshot.path));
    const restored = await snapshotRegular(snapshot.path, true);
    if (restored.exists) throw new Error("Profile v1 removed resource was concurrently recreated.");
    return restored;
  }
}
/** `destination` is the file written; when the configured path is a symbolic link,
 * `destinationLink` binds that link's path and text and `destination` is the file it resolved to. */
export type ProfileV1Intent = { target: string; destination: string; finalContent: string; binding: string; authorityHash: string; operation?: string; finalBytesBase64?: string; destinationLink?: DestinationLinkBinding };

/** Coach carries raw final bytes canonically, never a replacement-character text
 * round trip. Existing Profile v1 text callers keep their unchanged representation. */
export function profileV1FinalBytes(intent: Pick<ProfileV1Intent, "finalContent" | "finalBytesBase64" | "operation">): Buffer {
  if (intent.finalBytesBase64 === undefined) return Buffer.from(intent.finalContent);
  if (intent.finalContent !== "" || typeof intent.finalBytesBase64 !== "string" || !intent.operation?.startsWith("coach:")) {
    throw new Error("Invalid or ambiguous coach byte transport.");
  }
  const bytes = Buffer.from(intent.finalBytesBase64, "base64");
  if (bytes.toString("base64") !== intent.finalBytesBase64) throw new Error("Non-canonical coach byte transport.");
  return bytes;
}

async function previewArtifact(runtimeHome: string, name: string, hash: string): Promise<string> {
  await ensurePrivateDirectory(runtimeHome);
  await ensurePrivateDirectory(join(runtimeHome, "previews"));
  await ensurePrivateDirectory(join(runtimeHome, "previews", "profile-v1"));
  return join(runtimeHome, "previews", "profile-v1", `${name}-${hash}.json`);
}
function previewBytes(files: readonly Snapshot[], intent: ProfileV1Intent): Buffer {
  const payload = { version: 1, files: files.map(signature), intent };
  return Buffer.from(JSON.stringify({ payload, sha256: digest(JSON.stringify(payload)) }) + "\n");
}
export async function persistProfileV1Preview(runtimeHome: string, files: readonly Snapshot[], intent: ProfileV1Intent): Promise<string> {
  const hash = previewHash(files, intent), path = await previewArtifact(runtimeHome, intent.target, hash);
  const bytes = previewBytes(files, intent);
  await publishPreviewBytes(path, bytes, "Tampered persisted Profile v1 preview.");
  return path;
}
export async function assertProfileV1Preview(runtimeHome: string, hash: string, files: readonly Snapshot[], intent: ProfileV1Intent): Promise<void> {
  const path = await previewArtifact(runtimeHome, intent.target, hash);
  if (!(await snapshotRegular(path)).bytes.equals(previewBytes(files, intent))) throw new Error("Persisted Profile v1 preview drifted or was tampered.");
}
/** The sealed intent of a persisted preview, or undefined when it is absent or unreadable. Diagnostic only. */
export async function readPersistedProfileV1Intent(runtimeHome: string, target: string, hash: string): Promise<ProfileV1Intent | undefined> {
  try {
    const raw = JSON.parse((await snapshotRegular(join(runtimeHome, "previews", "profile-v1", `${target}-${hash}.json`))).bytes.toString());
    return raw?.sha256 === digest(JSON.stringify(raw.payload)) ? raw.payload.intent as ProfileV1Intent : undefined;
  } catch { return undefined; }
}

type Journal = {
  version: 1; ownerPid: number; lockToken?: string; targetName: string; target: string; destination: string; destinationExisted: boolean;
  targetMode: number; destinationMode: number; previewHash: string;
  targetBeforeSha256: string; destinationBeforeSha256: string;
  targetAfterSha256: string; destinationAfterSha256: string;
  authorityHash: string; registrationBeforeSha256: string; registrationPath: string;
  identities: Array<{ path: string; canonicalPath: string; nearestPath: string; nearestDev: number; nearestIno: number }>;
  sources: ReturnType<typeof signature>[];
  targetBeforeIdentity: ReturnType<typeof signature>; destinationBeforeIdentity: ReturnType<typeof signature>;
};
async function boundIdentity(path: string) {
  const i = await inspectFilesystemIdentity({ lexicalPath: path, home: "/", cwd: "/", caseMode: "unknown" });
  if (i.blocked) throw new Error(`Unsafe Profile v1 identity: ${i.diagnostics.map(d => d.code).join(",")}`);
  const parent = await lstat(i.realNearestExistingPath === i.canonicalPath ? dirname(i.canonicalPath) : i.realNearestExistingPath);
  return { path, canonicalPath: i.canonicalPath,
    nearestPath: i.realNearestExistingPath === i.canonicalPath ? dirname(i.canonicalPath) : i.realNearestExistingPath,
    nearestDev: parent.dev, nearestIno: parent.ino };
}
async function assertBoundIdentities(identities: Journal["identities"]): Promise<void> {
  for (const prior of identities) {
    const current = await boundIdentity(prior.path);
    // For an initially absent destination, the nearest ancestor can change only
    // as this transaction creates its own parent. Canonical aliases never change.
    if (current.canonicalPath !== prior.canonicalPath) throw new Error("Profile v1 canonical identity drift.");
    const ancestor = await lstat(prior.nearestPath);
    if (ancestor.dev !== prior.nearestDev || ancestor.ino !== prior.nearestIno) throw new Error("Profile v1 parent identity drift.");
  }
}

async function assertUnchanged(before: Snapshot): Promise<void> {
  const current = await snapshotRegular(before.path, !before.exists);
  if (JSON.stringify(signature(current)) !== JSON.stringify(signature(before))) {
    throw new Error(`Profile v1 resource drifted before replacement: ${before.path}`);
  }
}

async function assertStillOwned(path: string, bytes: Buffer, mode: number): Promise<void> {
  const current = await snapshotRegular(path);
  if (!current.bytes.equals(bytes) || current.mode !== mode) {
    throw new Error(`Profile v1 write was displaced: ${path}`);
  }
}

async function restoreIfOwned(before: Snapshot, intendedBytes: Buffer, intendedMode: number, after?: Snapshot): Promise<Snapshot> {
  const current = await snapshotRegular(before.path, true);
  if (JSON.stringify(signature(current)) === JSON.stringify(signature(before))) return current;
  if (!current.exists || !current.bytes.equals(intendedBytes) || current.mode !== intendedMode) {
    throw new Error(`Concurrent change at ${before.path}; refusing to overwrite it during compensation.`);
  }
  if (!after || JSON.stringify(signature(current)) !== JSON.stringify(signature(after))) throw new Error(`Concurrent identity change at ${before.path}; refusing compensation.`);
  return restore(before);
}

async function compensateIndependently(target: Snapshot, destination: Snapshot, binding: Buffer, finalContent: Buffer, targetAfter?: Snapshot, destinationAfter?: Snapshot): Promise<{ errors: string[]; targetRestored?: Snapshot }> {
  const errors: string[] = [];
  let targetRestored: Snapshot | undefined;
  try { await restoreIfOwned(destination, finalContent, destination.exists ? destination.mode : 0o644, destinationAfter); }
  catch (error) { errors.push(`destination: ${String(error)}`); }
  try { targetRestored = await restoreIfOwned(target, binding, target.mode, targetAfter); }
  catch (error) { errors.push(`target: ${String(error)}`); }
  return { errors, ...(targetRestored ? { targetRestored } : {}) };
}

async function testPause(name: string): Promise<void> {
  const duration = Number(process.env[name] ?? 0);
  if (Number.isInteger(duration) && duration > 0 && duration <= 10_000) await new Promise((resolve) => setTimeout(resolve, duration));
}

export async function applyProfileV1Transaction(args: {
  runtimeHome: string; targetName: string; target: Snapshot; destination: Snapshot;
  binding: string; finalContent: string; expectedHash: string; sources: readonly Snapshot[];
  authorityHash: string; operation?: string; finalBytesBase64?: string; validate: () => Promise<void>;
  validateDestination: () => Promise<void>; destinationLink?: DestinationLinkBinding;
}): Promise<void> {
  // Preparation is private and cannot mutate public resources. Its unique token
  // attributes a retained shared lock even if no canonical journal was published.
  const txRoot = join(args.runtimeHome, "transactions", "profile-v1");
  await ensurePrivateDirectory(args.runtimeHome);
  await ensurePrivateDirectory(join(args.runtimeHome, "transactions"));
  await ensurePrivateDirectory(txRoot);
  const lockToken = randomUUID();
  const preparationPath = join(txRoot, `.preparing-${args.targetName}-${lockToken}`);
  await mkdir(preparationPath, { mode: 0o700 });
  try {
    const payload = { version: 1, targetName: args.targetName, ownerPid: process.pid, lockToken, previewHash: args.expectedHash };
    await durableWrite(join(preparationPath, "preparation.json"), sealedUndoBytes(payload), 0o600);
    await syncDir(preparationPath);
    await syncDir(txRoot);
    return await withTargetRegistrationLock(args.runtimeHome,
      () => applyLocked({ ...args, preparationPath, lockToken }), { targetName: args.targetName, lockToken });
  } finally { await rm(preparationPath, { recursive: true, force: true }); }

}
async function applyLocked(args: {
  preparationPath: string; lockToken: string;
  runtimeHome: string; targetName: string; target: Snapshot; destination: Snapshot;
  binding: string; finalContent: string; expectedHash: string; sources: readonly Snapshot[];
  authorityHash: string; operation?: string; finalBytesBase64?: string; validate: () => Promise<void>;
  validateDestination: () => Promise<void>; destinationLink?: DestinationLinkBinding;
}): Promise<void> {
  const { runtimeHome, targetName, target, destination, binding, finalContent, expectedHash, sources, authorityHash, operation, finalBytesBase64, destinationLink } = args;
  const validate = async () => {
    if (destinationLink) await assertDestinationLinkUnchanged(destinationLink, destination.path);
    await args.validate();
  };
  const txRoot = join(runtimeHome, "transactions", "profile-v1");
  const tx = join(txRoot, targetName);
  const completedPath = join(txRoot, "completed", `${targetName}-${expectedHash}`);
  const bindingBytes = Buffer.from(binding);
  const finalBytes = profileV1FinalBytes({ finalContent, operation, finalBytesBase64 });
  await ensurePrivateDirectory(runtimeHome);
  await ensurePrivateDirectory(join(runtimeHome, "transactions"));
  await ensurePrivateDirectory(txRoot);
  try {
    await lstat(tx);
    throw new Error(`Unresolved Profile v1 transaction at ${tx}; run gentlesmith v1 recover --target ${targetName} --apply after inspecting it.`);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const preparationPath = args.preparationPath;
  if (process.env.GENTLESMITH_V1_TEST_EXIT_DURING_PREPARATION === "before-validation") process.exit(86);
  let journaled = false;
  let registrationBefore: Buffer | undefined;
  let registrationPath: string | undefined;
  let identities: Journal["identities"] = [];
  let targetAfter: Snapshot | undefined;
  let destinationAfter: Snapshot | undefined;
  try {
    await validate();
    await assertProfileV1ResourceSeparation(target, destination, sources);
    const registration = await readTargetRegistration(runtimeHome, targetName);
    if (!registration) throw new Error("Target registration required; run target adopt before preview.");
    registrationPath = registration.recordPath;
    registrationBefore = (await snapshotRegular(registrationPath)).bytes;
    identities = await Promise.all([target, destination, ...sources].map(f => boundIdentity(f.path)));
    const fresh = await Promise.all([...sources, target, destination].map((file) => snapshotRegular(file.path, !file.exists)));
    const currentHash = previewHash(fresh, { target: targetName, destination: destination.path, binding, finalContent, authorityHash, ...(operation ? {operation} : {}), ...(finalBytesBase64 !== undefined ? {finalBytesBase64} : {}), ...(destinationLink ? {destinationLink} : {}) });
    if (currentHash !== expectedHash) throw new Error("Profile v1 preview drifted before transaction write.");
    await durableWrite(join(preparationPath, "registration.before"), registrationBefore, 0o600);
    await durableWrite(join(preparationPath, "target.before"), target.bytes, 0o600);
    if (destination.exists) await durableWrite(join(preparationPath, "destination.before"), destination.bytes, 0o600);
    const journal: Journal = {
      version: 1, ownerPid: process.pid, lockToken: args.lockToken, targetName, target: target.path, destination: destination.path,
      destinationExisted: destination.exists, targetMode: target.mode, destinationMode: destination.mode,
      previewHash: expectedHash, targetBeforeSha256: digest(target.bytes), destinationBeforeSha256: digest(destination.bytes),
      targetAfterSha256: digest(bindingBytes), destinationAfterSha256: digest(finalBytes),
      authorityHash, registrationBeforeSha256: digest(registrationBefore), registrationPath,
      identities, sources: sources.map(signature),
      targetBeforeIdentity: signature(target), destinationBeforeIdentity: signature(destination),
    };
    const journalBytes = Buffer.from(JSON.stringify(journal) + "\n");
    await durableWrite(join(preparationPath, "journal.json"), journalBytes, 0o600);
    if (process.env.GENTLESMITH_V1_TEST_EXIT_DURING_PREPARATION === "before-seal") process.exit(86);
    await durableWrite(join(preparationPath, "journal.sha256"), Buffer.from(`${digest(journalBytes)}\n`), 0o600);
    await syncDir(preparationPath);
    // No public resource write is permitted before this sealed publication.
    await rename(preparationPath, tx);
    await syncDir(txRoot);
    journaled = true;
    await testPause("GENTLESMITH_V1_TEST_PAUSE_AFTER_BACKUP_MS");
    await validate();
    await assertProfileV1ResourceSeparation(target, destination, sources);
    await assertBoundIdentities(identities);
    for (const source of sources) await assertUnchanged(source);
    await assertUnchanged(target);
    await assertUnchanged(destination);
    if (!target.bytes.equals(bindingBytes)) await atomicReplace(target.path, bindingBytes, target.mode, async () => {
      await validate();
      await assertProfileV1ResourceSeparation(target, destination, sources);
      await assertBoundIdentities(identities);
      for (const source of sources) await assertUnchanged(source);
      await assertUnchanged(target);
      await assertUnchanged(destination);
    });
    await assertStillOwned(target.path, bindingBytes, target.mode);
    targetAfter = await snapshotRegular(target.path);
    await writeIdentityEvidence(tx, "target.after", targetAfter);
    const registrationAfter = target.bytes.equals(bindingBytes) ? registrationBefore
      : await transitionTargetRegistration({ home: runtimeHome, name: targetName, previousRecord: registrationBefore,
          expectedRecord: registrationBefore, source: target.bytes, final: bindingBytes, operationId: expectedHash, expectedIdentity: targetAfter });
    await durableWrite(join(tx, "registration.after"), registrationAfter, 0o600);
    await durableWrite(join(tx, "target.written"), Buffer.from(`${digest(bindingBytes)}\n`), 0o600);
    await syncDir(tx);
    if (process.env.GENTLESMITH_V1_TEST_EXIT_AFTER_TARGET_WRITE === "1") process.exit(86);
    await testPause("GENTLESMITH_V1_TEST_PAUSE_AFTER_TARGET_WRITE_MS");
    if (process.env.GENTLESMITH_V1_FAIL_AFTER_TARGET_WRITE === "1") throw new Error("Injected Profile v1 failure after target write.");
    await assertBoundIdentities(identities);
    for (const source of sources) await assertUnchanged(source);
    await assertUnchanged(targetAfter);
    await assertStillOwned(target.path, bindingBytes, target.mode);
    await assertUnchanged(destination);
    if (!destination.exists || !destination.bytes.equals(finalBytes)) {
      await atomicReplace(destination.path, finalBytes, destination.exists ? destination.mode : 0o644, async () => {
        await assertProfileV1ResourceSeparation(targetAfter!, destination, sources);
        await assertBoundIdentities(identities);
        for (const source of sources) await assertUnchanged(source);
        await assertUnchanged(targetAfter!);
        await assertStillOwned(target.path, bindingBytes, target.mode);
        await assertUnchanged(destination);
        // Binding/registration changed under our control. Recheck the frozen
        // destination permission, not the now-obsolete whole-plan authority.
        if (destinationLink) await assertDestinationLinkUnchanged(destinationLink, destination.path);
        await args.validateDestination();
      });
      await assertStillOwned(destination.path, finalBytes, destination.exists ? destination.mode : 0o644);
    }
    destinationAfter = await snapshotRegular(destination.path);
    await writeIdentityEvidence(tx, "destination.after", destinationAfter);
    const applied = { version: 1, previewHash: expectedHash, authorityHash,
      files: [...sources, await snapshotRegular(target.path), await snapshotRegular(destination.path)].map(signature),
      registrationSha256: digest(registrationAfter), journalSha256: digest(journalBytes) };
    const appliedBytes = Buffer.from(JSON.stringify(applied) + "\n");
    await durableWrite(join(tx, "applied.json"), appliedBytes, 0o600);
    await durableWrite(join(tx, "applied.sha256"), Buffer.from(`${digest(appliedBytes)}\n`), 0o600);
    await ensurePrivateDirectory(join(txRoot, "completed"));
    await rename(tx, completedPath);
  } catch (error) {
    if (journaled) {
      const failures: string[] = [];
      try { await assertBoundIdentities(identities); }
      catch (identityError) { throw new Error(`Profile v1 apply failed; identity drift prevents compensation; evidence retained at ${tx}. ${identityError}`); }
      const compensated = await compensateIndependently(target, destination, bindingBytes, finalBytes, targetAfter, destinationAfter);
      failures.push(...compensated.errors);
      if (registrationBefore && registrationPath) {
        try {
          const restored = compensated.targetRestored;
          if (!restored) throw new Error("Target restoration identity is unproven; registration remains stale.");
          await assertUnchanged(restored);
          const expectedRecord = (await snapshotRegular(registrationPath)).bytes;
          const afterPath = join(tx, "registration.after");
          const after = await snapshotRegular(afterPath, true);
          if (!expectedRecord.equals(registrationBefore) && (!after.exists || !expectedRecord.equals(after.bytes))) {
            throw new Error("Concurrent registration change; refusing compensation.");
          }
          await transitionTargetRegistration({ home: runtimeHome, name: targetName, previousRecord: registrationBefore,
            expectedRecord, source: target.bytes, final: target.bytes, operationId: `rollback:${expectedHash}`, expectedIdentity: restored });
        } catch (registrationError) { failures.push(`registration: ${String(registrationError)}`); }
      }
      if (failures.length > 0) {
        throw new Error(`Profile v1 apply failed; compensation incomplete. Durable recovery evidence retained at ${tx}. Cause: ${String(error)}; rollback: ${failures.join("; ")}`);
      }
      await rm(tx, { recursive: true });
      await syncDir(txRoot);
    } else { await rm(preparationPath, { recursive: true, force: true }); }
    throw error;
  }
  // Publication ends compensation: the completed receipt and applied resources
  // must stay coherent even when confirming directory durability fails.
  try {
    await syncDir(dirname(completedPath));
    await syncDir(txRoot);
  } catch (error) {
    throw new Error(`Profile v1 completion durability is uncertain; completed receipt retained at ${completedPath}. Retry the exact reviewed apply command to validate its receipt; do not run v1 recover. Cause: ${String(error)}`);
  }
}

function validDigest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }

export async function recoverProfileV1Transaction(runtimeHome: string, targetName: string): Promise<{ target: string; destination?: string; preparationOnly?: boolean; preparationPath?: string }> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(targetName)) throw new Error("Invalid Profile v1 recovery target.");
  const tx = join(runtimeHome, "transactions", "profile-v1", targetName);
  try { await lstat(tx); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return recoverUnpublishedPreparation(runtimeHome, targetName);
  }
  const bytes = (await snapshotRegular(join(tx, "journal.json"))).bytes;
  const seal = (await snapshotRegular(join(tx, "journal.sha256"))).bytes.toString().trim();
  if (seal !== digest(bytes)) throw new Error("Profile v1 recovery journal hash mismatch; refusing recovery.");
  const journal = JSON.parse(bytes.toString()) as Journal;
  if (journal.targetName !== targetName || !Number.isInteger(journal.ownerPid) || journal.ownerPid <= 0) throw new Error("Invalid recovery lock binding.");
  return withTargetRegistrationRecoveryLock(runtimeHome, journal.ownerPid, () => recoverLocked(runtimeHome, targetName),
    journal.lockToken ? { targetName, lockToken: journal.lockToken } : undefined);
}
/** Absence of a journal alone never authorizes lock removal or deleting bytes. */
async function recoverUnpublishedPreparation(runtimeHome: string, targetName: string) {
  const txRoot = join(runtimeHome, "transactions", "profile-v1");
  await ensurePrivateDirectory(runtimeHome);
  await ensurePrivateDirectory(join(runtimeHome, "transactions"));
  await ensurePrivateDirectory(txRoot);
  const lock = await snapshotRegular(join(runtimeHome, ".target-authority", ".lock"));
  const descriptor = JSON.parse(lock.bytes.toString());
  if (descriptor?.version !== 1 || descriptor.kind !== "profile-v1" || descriptor.targetName !== targetName
    || !Number.isInteger(descriptor.ownerPid) || descriptor.ownerPid <= 0
    || typeof descriptor.lockToken !== "string" || !/^[a-f0-9-]{36}$/.test(descriptor.lockToken)) {
    throw new Error("No token-bound Profile v1 preparation proves this retained lock; inspect it manually.");
  }
  const preparationPath = join(txRoot, `.preparing-${targetName}-${descriptor.lockToken}`);
  const info = await lstat(preparationPath);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe Profile v1 preparation directory.");
  const preparation = await snapshotRegular(join(preparationPath, "preparation.json"));
  const raw = JSON.parse(preparation.bytes.toString());
  const p = raw.payload;
  if (!p || raw.sha256 !== digest(JSON.stringify(p)) || p.version !== 1 || p.targetName !== targetName
    || p.ownerPid !== descriptor.ownerPid || p.lockToken !== descriptor.lockToken || !validDigest(p.previewHash)) {
    throw new Error("Invalid Profile v1 preparation binding; refusing recovery.");
  }
  return withTargetRegistrationRecoveryLock(runtimeHome, descriptor.ownerPid, async () => {
    try { await lstat(join(txRoot, targetName)); throw new Error("Profile v1 transaction was published; use its journal recovery."); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await assertUnchanged(preparation);
    // All staged evidence remains intact. No target, destination, or registration
    // was written: publication is the mandatory boundary before any such write.
    return { target: join(runtimeHome, "targets", `${targetName}.yaml`), preparationOnly: true, preparationPath };
  }, { targetName, lockToken: descriptor.lockToken });
}
async function recoverLocked(runtimeHome: string, targetName: string): Promise<{ target: string; destination: string }> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(targetName)) throw new Error(`Invalid target name: ${targetName}`);
  const txRoot = join(runtimeHome, "transactions", "profile-v1");
  const tx = join(txRoot, targetName);
  await ensurePrivateDirectory(runtimeHome);
  await ensurePrivateDirectory(join(runtimeHome, "transactions"));
  await ensurePrivateDirectory(txRoot);
  const txInfo = await lstat(tx);
  if (!txInfo.isDirectory() || txInfo.isSymbolicLink()) throw new Error(`Unsafe Profile v1 transaction directory: ${tx}`);
  const journalBytes = (await snapshotRegular(join(tx, "journal.json"))).bytes;
  const seal = (await snapshotRegular(join(tx, "journal.sha256"))).bytes.toString("utf8").trim();
  if (seal !== digest(journalBytes)) throw new Error("Profile v1 recovery journal hash mismatch; refusing recovery.");
  const raw: unknown = JSON.parse(journalBytes.toString("utf8"));
  if (!raw || typeof raw !== "object") throw new Error("Invalid Profile v1 recovery journal.");
  const journal = raw as Journal;
  const expectedTarget = join(runtimeHome, "targets", `${targetName}.yaml`);
  if (journal.version !== 1 || !Number.isInteger(journal.ownerPid) || journal.ownerPid <= 0
    || journal.targetName !== targetName || journal.target !== expectedTarget
    || typeof journal.destination !== "string" || !isAbsolute(journal.destination) || journal.destination === expectedTarget
    || typeof journal.destinationExisted !== "boolean" || !Number.isInteger(journal.targetMode)
    || !Number.isInteger(journal.destinationMode) || !validDigest(journal.previewHash)
    || !validDigest(journal.targetBeforeSha256) || !validDigest(journal.destinationBeforeSha256)
    || !validDigest(journal.targetAfterSha256) || !validDigest(journal.destinationAfterSha256)) {
    throw new Error("Invalid Profile v1 recovery journal binding.");
  }
  try { process.kill(journal.ownerPid, 0); throw new Error(`Profile v1 transaction owner ${journal.ownerPid} is still running; refusing concurrent recovery.`); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  const targetBackup = await snapshotRegular(join(tx, "target.before"));
  const destinationBackup = await snapshotRegular(join(tx, "destination.before"), !journal.destinationExisted);
  if (digest(targetBackup.bytes) !== journal.targetBeforeSha256
    || digest(destinationBackup.bytes) !== journal.destinationBeforeSha256
    || destinationBackup.exists !== journal.destinationExisted) {
    throw new Error("Profile v1 recovery backup hash mismatch; refusing recovery.");
  }
  const target = { ...targetBackup, path: journal.target, mode: journal.targetMode };
  const destination = { ...destinationBackup, path: journal.destination, mode: journal.destinationMode };
  await assertBoundIdentities(journal.identities);
  const registrationBefore = (await snapshotRegular(join(tx, "registration.before"))).bytes;
  if (digest(registrationBefore) !== journal.registrationBeforeSha256) throw new Error("Profile v1 registration backup hash mismatch.");
  const registrationCurrent = (await snapshotRegular(journal.registrationPath)).bytes;
  const registrationAfter = await snapshotRegular(join(tx, "registration.after"), true);
  if (!registrationCurrent.equals(registrationBefore) && (!registrationAfter.exists || !registrationCurrent.equals(registrationAfter.bytes))) {
    throw new Error("Profile v1 registration drift; refusing recovery.");
  }
  await assertRecoveryFileIdentity(tx, "target", journal.targetBeforeIdentity);
  await assertRecoveryFileIdentity(tx, "destination", journal.destinationBeforeIdentity);
  const errors: string[] = [];
  try { await restoreByHash(destination, journal.destinationAfterSha256, journal.destinationExisted ? journal.destinationMode : 0o644); }
  catch (error) { errors.push(`destination: ${String(error)}`); }
  if (errors.length === 0) await writeIdentityEvidence(tx, "destination.restored", await snapshotRegular(destination.path, true));
  let targetRestored: Snapshot | undefined;
  try { targetRestored = await restoreByHash(target, journal.targetAfterSha256, journal.targetMode); }
  catch (error) { errors.push(`target: ${String(error)}`); }
  if (targetRestored) await writeIdentityEvidence(tx, "target.restored", targetRestored);
  try {
    if (!targetRestored) throw new Error("Target restoration identity is unproven.");
    await assertUnchanged(targetRestored);
    await transitionTargetRegistration({ home: runtimeHome, name: targetName, previousRecord: registrationBefore,
      expectedRecord: registrationCurrent, source: target.bytes, final: target.bytes, operationId: `recover:${journal.previewHash}`, expectedIdentity: targetRestored });
  } catch (error) { errors.push(`registration: ${String(error)}`); }
  if (errors.length > 0) throw new Error(`Profile v1 recovery incomplete; journal retained at ${tx}. ${errors.join("; ")}`);
  await rm(tx, { recursive: true });
  await syncDir(txRoot);
  return { target: journal.target, destination: journal.destination };
}

async function restoreByHash(before: Snapshot, expectedAfterSha256: string, expectedAfterMode: number): Promise<Snapshot> {
  const current = await snapshotRegular(before.path, true);
  if (current.exists === before.exists && digest(current.bytes) === digest(before.bytes) && current.mode === before.mode) return current;
  if (!current.exists || digest(current.bytes) !== expectedAfterSha256 || current.mode !== expectedAfterMode) {
    throw new Error(`Concurrent change at ${before.path}; refusing to overwrite it during recovery.`);
  }
  return restore(before);
}


/** Exact completed-receipt replay only; absence is not no-op authority. */
export async function replayProfileV1Transaction(runtimeHome: string, name: string, hash: string, profilePath: string): Promise<boolean> {
  const tx = join(runtimeHome, "transactions", "profile-v1", "completed", `${name}-${hash}`);
  let info: Stats;
  try { info = await lstat(tx); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe completed Profile v1 receipt directory.");
  if ((await snapshotRegular(join(tx, "undo.started"), true)).exists) throw new Error("Completed Profile v1 undo already started; the old forward receipt cannot replay.");
  if ((await snapshotRegular(join(tx, "rollback.started"), true)).exists) throw new Error("Completed transaction rollback already started; inspect retained evidence.");
  const journalBytes = (await snapshotRegular(join(tx, "journal.json"))).bytes;
  if ((await snapshotRegular(join(tx, "journal.sha256"))).bytes.toString().trim() !== digest(journalBytes)) throw new Error("Tampered completed Profile v1 journal.");
  const j = JSON.parse(journalBytes.toString()) as Journal;
  const aBytes = (await snapshotRegular(join(tx, "applied.json"))).bytes;
  if ((await snapshotRegular(join(tx, "applied.sha256"))).bytes.toString().trim() !== digest(aBytes)) throw new Error("Tampered Profile v1 applied receipt.");
  const a = JSON.parse(aBytes.toString());
  if (j.previewHash !== hash || j.targetName !== name || j.target !== join(runtimeHome, "targets", `${name}.yaml`)
    || j.sources[0]?.path !== profilePath || a.previewHash !== hash || a.journalSha256 !== digest(journalBytes)
    || a.authorityHash !== j.authorityHash) throw new Error("Profile v1 receipt binding mismatch.");
  const persisted = (await snapshotRegular(join(runtimeHome, "previews", "profile-v1", `${name}-${hash}.json`))).bytes;
  const reviewed = JSON.parse(persisted.toString());
  if (!reviewed.payload || reviewed.sha256 !== digest(JSON.stringify(reviewed.payload))
    || !persisted.equals(Buffer.from(JSON.stringify(reviewed) + "\n"))
    || digest(JSON.stringify({version: 1, files: reviewed.payload.files, intent: {...reviewed.payload.intent,
      finalContent: digest(profileV1FinalBytes(reviewed.payload.intent)), binding: digest(reviewed.payload.intent.binding)}})) !== hash) {
    throw new Error("Tampered original Profile v1 preview receipt.");
  }
  await assertBoundIdentities(j.identities);
  const r = await readTargetRegistration(runtimeHome, name);
  if (!r || r.recordHash !== a.registrationSha256) throw new Error("Applied Profile v1 registration drift.");
  const current = await Promise.all([...j.sources.map(f => f.path), j.target, j.destination].map(path => snapshotRegular(path)));
  if (JSON.stringify(current.map(signature)) !== JSON.stringify(a.files)) throw new Error("Applied Profile v1 resource drift; preview again.");
  if (digest((await snapshotRegular(join(tx, "target.before"))).bytes) !== j.targetBeforeSha256
    || digest((await snapshotRegular(join(tx, "registration.before"))).bytes) !== j.registrationBeforeSha256
    || digest((await snapshotRegular(join(tx, "destination.before"), !j.destinationExisted)).bytes) !== j.destinationBeforeSha256) throw new Error("Tampered completed Profile v1 backup.");
  return true;
}


async function writeIdentityEvidence(tx: string, name: string, file: Snapshot): Promise<void> {
  const payload = signature(file);
  const bytes = Buffer.from(JSON.stringify({payload, sha256: digest(JSON.stringify(payload))}) + "\n");
  const path = join(tx, `${name}.json`);
  try { await durableWrite(path, bytes, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!(await snapshotRegular(path)).bytes.equals(bytes)) throw new Error("Recovery identity evidence drift.");
  }
}
async function assertRecoveryFileIdentity(tx: string, name: string, before: ReturnType<typeof signature>): Promise<void> {
  const current = signature(await snapshotRegular(before.path, !before.exists));
  if (JSON.stringify(current) === JSON.stringify(before)) return;
  for (const stage of ["after", "restored"]) {
    const record = await snapshotRegular(join(tx, `${name}.${stage}.json`), true);
    if (!record.exists) continue;
    const raw = JSON.parse(record.bytes.toString());
    if (!raw.payload || raw.sha256 !== digest(JSON.stringify(raw.payload))) throw new Error("Tampered recovery identity evidence.");
    if (JSON.stringify(current) === JSON.stringify(raw.payload)) return;
  }
  throw new Error(`Profile v1 ${name} identity drift; refusing recovery.`);
}


/** Writable resources must not alias each other or any immutable profile input. */
export async function assertProfileV1ResourceSeparation(target: Snapshot, destination: Snapshot, sources: readonly Snapshot[]): Promise<void> {
  const files = [target, destination, ...sources];
  const identities = await Promise.all(files.map(async file => {
    const identity = await inspectFilesystemIdentity({ lexicalPath: file.path, home: "/", cwd: "/", caseMode: "unknown" });
    if (identity.blocked || identity.exists !== file.exists || (file.exists && identity.inodeKey !== `inode:${file.dev}:${file.ino}`)) {
      throw new Error("Profile v1 resource identity drift during separation check.");
    }
    return identity;
  }));
  for (let writable = 0; writable < 2; writable++) {
    for (let other = writable + 1; other < identities.length; other++) {
      const a = identities[writable]!, b = identities[other]!;
      const sameInode = files[writable]!.exists && files[other]!.exists
        && files[writable]!.dev === files[other]!.dev && files[writable]!.ino === files[other]!.ino;
      if (sameInode || a.canonicalPath === b.canonicalPath || a.resourceKeys.some(key => b.resourceKeys.includes(key))) {
        throw new Error("Profile v1 target, destination, manifest, and artifacts must be separate canonical filesystem resources.");
      }
    }
  }
}


/** Coach-scoped successful-apply undo. Retains backups; partial undo fails closed. */
export async function rollbackCompletedProfileV1Transaction(runtimeHome: string, name: string, hash: string, apply: boolean,
  validateDestination: (path: string) => Promise<void>): Promise<{ destination: string; backupPath: string }> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) || !validDigest(hash)) throw new Error("Invalid coach rollback identity.");
  const tx = join(runtimeHome, "transactions", "profile-v1", "completed", `${name}-${hash}`);
  const execute = async () => {
    const j = JSON.parse((await snapshotRegular(join(tx, "journal.json"))).bytes.toString()) as Journal;
    await validateDestination(j.destination);
    if (!await replayProfileV1Transaction(runtimeHome, name, hash, j.sources[0]!.path)) throw new Error("Missing completed coach transaction.");
    const reviewed = JSON.parse((await snapshotRegular(join(runtimeHome, "previews", "profile-v1", `${name}-${hash}.json`))).bytes.toString());
    if (!reviewed.payload.intent.operation?.startsWith("coach:")) throw new Error("Not a coach migration transaction.");
    const result = { destination: j.destination, backupPath: join(tx, "destination.before") };
    if (!apply) return result;
    const target = await snapshotRegular(j.target), destination = await snapshotRegular(j.destination);
    const targetBackup = (await snapshotRegular(join(tx, "target.before"))).bytes;
    const destinationBackup = (await snapshotRegular(join(tx, "destination.before"))).bytes;
    const previousRecord = (await snapshotRegular(join(tx, "registration.before"))).bytes;
    const expectedRecord = (await snapshotRegular(join(tx, "registration.after"))).bytes;
    await durableWrite(join(tx, "rollback.started"), Buffer.from(hash + "\n"), 0o600);
    await syncDir(tx);
    await assertBoundIdentities(j.identities);
    await assertUnchanged(target); await assertUnchanged(destination);
    const restoredDestination = await atomicReplace(destination.path, destinationBackup, j.destinationMode, async () => {
      await assertBoundIdentities(j.identities); await assertUnchanged(target); await assertUnchanged(destination);
    });
    await writeIdentityEvidence(tx, "coach.destination.restored", restoredDestination);
    const restoredTarget = await atomicReplace(target.path, targetBackup, j.targetMode, async () => {
      await assertBoundIdentities(j.identities); await assertUnchanged(target); await assertUnchanged(restoredDestination);
    });
    await writeIdentityEvidence(tx, "coach.target.restored", restoredTarget);
    await transitionTargetRegistration({ home: runtimeHome, name, previousRecord, expectedRecord,
      source: targetBackup, final: targetBackup, operationId: `coach-rollback:${hash}`, expectedIdentity: restoredTarget });
    await durableWrite(join(tx, "rollback.completed"), Buffer.from(hash + "\n"), 0o600);
    await syncDir(tx);
    return result;
  };
  return apply ? withTargetRegistrationLock(runtimeHome, execute) : execute();
}

/** The selected completed transaction is the authority for this inverse only.
 * Manager/path scope is supplied by the CLI, never inferred from empty claims. */
export type ProfileV1UndoResources = {
  target: Snapshot; destination: Snapshot;
  targetBefore: Snapshot; destinationBefore: Snapshot; originalIntent: ProfileV1Intent;
};
type UndoAuthority = { hash: string; validateDestination: () => Promise<void> };
type UndoArguments = {
  runtimeHome: string; targetName: string; transactionHash: string; apply: boolean; expectedUndoHash?: string;
  validateScope: (resources: ProfileV1UndoResources) => Promise<void>;
  authorize: (resources: ProfileV1UndoResources) => Promise<UndoAuthority>;
};

async function readUndoEvidence(runtimeHome: string, name: string, hash: string) {
  const tx = join(runtimeHome, "transactions", "profile-v1", "completed", `${name}-${hash}`);
  for (const path of [runtimeHome, join(runtimeHome, "transactions"), join(runtimeHome, "transactions", "profile-v1"), dirname(tx), tx]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe completed Profile v1 evidence directory.");
  }
  const assets: Snapshot[] = [];
  const asset = async (path: string, missing = false) => {
    const file = await snapshotRegular(path, missing); assets.push(file); return file;
  };
  const sealed = async (stem: string) => {
    const file = await asset(join(tx, `${stem}.json`));
    const seal = await asset(join(tx, `${stem}.sha256`));
    if (!seal.bytes.equals(Buffer.from(digest(file.bytes) + "\n"))) throw new Error(`Tampered Profile v1 ${stem} evidence.`);
    return JSON.parse(file.bytes.toString());
  };
  const j = await sealed("journal") as Journal;
  const a = await sealed("applied") as { version: number; previewHash: string; authorityHash: string; journalSha256: string;
    registrationSha256: string; files: ReturnType<typeof signature>[] };
  if (j.version !== 1 || j.targetName !== name || j.previewHash !== hash
    || j.target !== join(runtimeHome, "targets", `${name}.yaml`) || !isAbsolute(j.destination)
    || typeof j.destinationExisted !== "boolean" || !Array.isArray(j.sources) || j.sources.length === 0
    || !Array.isArray(j.identities) || j.registrationPath !== join(await realpath(runtimeHome), ".target-authority", "records", `${name}.json`)
    || !Number.isInteger(j.targetMode) || j.targetMode < 0 || j.targetMode > 0o777
    || !Number.isInteger(j.destinationMode) || j.destinationMode < 0 || j.destinationMode > 0o777
    || a.version !== 1 || a.previewHash !== hash || a.authorityHash !== j.authorityHash
    || a.journalSha256 !== digest(assets[0]!.bytes)) throw new Error("Completed Profile v1 undo binding mismatch.");
  const persisted = await asset(join(runtimeHome, "previews", "profile-v1", `${name}-${hash}.json`));
  const p = JSON.parse(persisted.bytes.toString());
  const intent = p.payload?.intent as ProfileV1Intent;
  if (!intent || intent.operation !== undefined || intent.finalBytesBase64 !== undefined
    || intent.target !== name || intent.destination !== j.destination || intent.authorityHash !== j.authorityHash
    || typeof intent.binding !== "string" || typeof intent.finalContent !== "string"
    || (intent.destinationLink !== undefined && !isDestinationLinkBinding(intent.destinationLink))
    || p.sha256 !== digest(JSON.stringify(p.payload))
    || !persisted.bytes.equals(Buffer.from(JSON.stringify(p) + "\n"))
    || digest(JSON.stringify({ version: 1, files: p.payload.files, intent: { ...intent,
      finalContent: digest(profileV1FinalBytes(intent)), binding: digest(intent.binding) } })) !== hash
    || JSON.stringify(p.payload.files) !== JSON.stringify([...j.sources, j.targetBeforeIdentity, j.destinationBeforeIdentity])
    || j.targetBeforeIdentity.path !== j.target || j.destinationBeforeIdentity.path !== j.destination
    || j.destinationBeforeIdentity.exists !== j.destinationExisted
    || digest(intent.binding) !== j.targetAfterSha256 || digest(profileV1FinalBytes(intent)) !== j.destinationAfterSha256
    || JSON.stringify(j.identities.map(f => f.path)) !== JSON.stringify([j.target, j.destination, ...j.sources.map(f => f.path)])) {
    throw new Error("Tampered or unsupported original Profile v1 preview for undo.");
  }
  const targetBackup = await asset(join(tx, "target.before"));
  const destinationBackup = await asset(join(tx, "destination.before"), !j.destinationExisted);
  const registrationBefore = await asset(join(tx, "registration.before"));
  const registrationAfter = await asset(join(tx, "registration.after"));
  if (digest(targetBackup.bytes) !== j.targetBeforeSha256 || digest(destinationBackup.bytes) !== j.destinationBeforeSha256
    || destinationBackup.exists !== j.destinationExisted || digest(registrationBefore.bytes) !== j.registrationBeforeSha256
    || digest(registrationAfter.bytes) !== a.registrationSha256
    || j.targetBeforeIdentity.sha256 !== j.targetBeforeSha256 || j.targetBeforeIdentity.mode !== j.targetMode
    || j.destinationBeforeIdentity.sha256 !== j.destinationBeforeSha256 || j.destinationBeforeIdentity.mode !== j.destinationMode) {
    throw new Error("Tampered completed Profile v1 undo backup/registration.");
  }
  // Undo restores from sealed backups and never reads profile sources, so their
  // identities and bytes are neither checked nor bound into the undo preview:
  // editing or removing them after the apply is not drift for this inverse.
  const identities = j.identities.filter(f => f.path === j.target || f.path === j.destination);
  await assertBoundIdentities(identities);
  if (intent.destinationLink) await assertDestinationLinkUnchanged(intent.destinationLink, j.destination);
  const target = await snapshotRegular(j.target), destination = await snapshotRegular(j.destination, true);
  await assertProfileV1ResourceSeparation(target, destination, []);
  const resources: ProfileV1UndoResources = { target, destination, originalIntent: intent,
    targetBefore: { ...targetBackup, path: j.target, mode: j.targetMode },
    destinationBefore: { ...destinationBackup, path: j.destination, mode: j.destinationMode } };
  return { tx, j, a, assets, identities, registrationBefore, registrationAfter, resources };
}

export type ProfileV1UndoneSince = { transaction: string; undoneAt: string };

/** Undo previews seal only the undone transaction hashes; older previews sealed
 * `{ transaction, undoneAt }` objects, which are read back by their hash. */
function undoneTransactions(payload: { undoneSince?: unknown }): string[] {
  const entries = Array.isArray(payload.undoneSince) ? payload.undoneSince : [];
  const hashes = entries.map(entry => typeof entry === "string" ? entry : (entry as { transaction?: unknown })?.transaction);
  if (!hashes.every(validDigest)) throw new Error("Profile v1 undo refused: invalid undoneSince evidence in a sealed undo preview.");
  return hashes as string[];
}

/** `undoneAt` is display-only, never hashed: receipts sealed before it was
 * recorded fall back to their file's mtime, which can change without drift.
 * Every hash is on the proven chain, so a missing or tampered receipt is an
 * evidence failure, not a missing timestamp. */
async function describeUndone(runtimeHome: string, name: string, hashes: string[]): Promise<ProfileV1UndoneSince[]> {
  return Promise.all(hashes.map(async transaction => {
    const path = join(runtimeHome, "transactions", "profile-v1", "completed", `${name}-${transaction}`, "undo.applied.json");
    try {
      const file = await snapshotRegular(path);
      const { payload } = await readSealedUndo(path);
      return { transaction, undoneAt: typeof payload.undoneAt === "string" ? payload.undoneAt : new Date(file.mtimeMs).toISOString() };
    } catch (error) {
      throw new Error(`Profile v1 undo refused: undo receipt of transaction ${transaction} at ${path} cannot be verified; inspect it before undoing. Cause: ${String(error)}`);
    }
  }));
}

/** Undo of T is allowed only while the target and destination hold exactly the
 * bytes/mode T left and the registration record is T's own, or was reached from
 * it solely by sealed undos of later transactions in reverse order. Identity
 * (inode/mtime/ctime) is not compared: every Gentlesmith write replaces inodes. */
async function proveUndoBase(runtimeHome: string, name: string, hash: string, registrationPath: string,
  a: { registrationSha256: string; files: ReturnType<typeof signature>[] }, resources: ProfileV1UndoResources) {
  const foreign = (path: string) => new Error(`Profile v1 undo refused: ${path} no longer holds the bytes transaction ${hash} left; `
    + `something outside Gentlesmith changed it. Restore those bytes (or keep the change and do not undo ${hash}).`);
  const left = (file: Snapshot, expected: ReturnType<typeof signature> | undefined) => !!expected && expected.path === file.path
    && file.exists && expected.exists && digest(file.bytes) === expected.sha256 && file.mode === expected.mode;
  // The chain is walked first so a still-applied later transaction is reported
  // as such, not as a foreign change of the bytes it legitimately wrote.
  const record = await snapshotRegular(registrationPath, true);
  if (!record.exists) throw new Error(`Profile v1 undo refused: registration record ${registrationPath} is missing; inspect target ${name} before undoing.`);
  const recordHash = digest(record.bytes);
  // Other completed transactions are read only when the record moved on. A
  // transaction applies over exactly one registration record, so it can follow a
  // walk step only if its record-before is that step's record. Unverifiable
  // evidence (unsealed, tampered or mis-bound journal) is provably off the path
  // only when journal.json still parses and names a valid record-before that
  // differs from every record the walk steps from; such evidence is a warning.
  // Otherwise its record-before is unknown (journal missing, unreadable or without
  // a valid digest) and it could follow any step, so every step refuses while it
  // exists. The record-before of a tampered journal is read from unsealed bytes:
  // rewriting it hides the directory exactly as deleting it would, which no check
  // here can detect either. A directory with no entries was never a transaction
  // (publication renames a fully prepared directory) and is ignored.
  const completed = join(runtimeHome, "transactions", "profile-v1", "completed");
  const later = new Map<string, { hash: string; tx: string }[]>();
  const unverified: { hash: string; tx: string; recordBefore?: string }[] = [];
  if (a.registrationSha256 !== recordHash) for (const entry of await readdir(completed)) {
    const match = new RegExp(`^${name}-([a-f0-9]{64})$`).exec(entry);
    if (!match || match[1] === hash) continue;
    const tx = join(completed, entry);
    let recordBefore: string | undefined;
    try {
      const journal = await snapshotRegular(join(tx, "journal.json"), true);
      if (!journal.exists) {
        if ((await readdir(tx)).length === 0) continue;
        throw new Error("journal");
      }
      const j = JSON.parse(journal.bytes.toString()) as Journal;
      if (validDigest(j?.registrationBeforeSha256)) recordBefore = j.registrationBeforeSha256;
      if ((await snapshotRegular(join(tx, "journal.sha256"))).bytes.toString() !== digest(journal.bytes) + "\n") throw new Error("seal");
      if (j.targetName !== name || j.previewHash !== match[1] || !recordBefore) throw new Error("binding");
      later.set(recordBefore, [...later.get(recordBefore) ?? [], { hash: match[1]!, tx }]);
    } catch { unverified.push({ hash: match[1]!, tx, ...(recordBefore ? { recordBefore } : {}) }); }
  }
  const undone: string[] = [];
  const visited = new Set([hash]);
  let cursor = a.registrationSha256;
  while (cursor !== recordHash) {
    const next = (later.get(cursor) ?? []).filter(candidate => !visited.has(candidate.hash));
    const suspects = unverified.filter(u => u.recordBefore === undefined || u.recordBefore === cursor);
    if (next.length === 0 && suspects.length > 0) {
      throw new Error(`Profile v1 undo refused: registration record ${registrationPath} cannot be traced back to transaction ${hash}; `
        + `completed evidence of transaction(s) ${suspects.map(u => `${u.hash} at ${u.tx}`).join(", ")} is unreadable or tampered `
        + "and may be on that path. Inspect it before undoing.");
    }
    if (suspects.length > 0) {
      throw new Error(`Profile v1 undo refused: transaction(s) ${next.map(c => `${c.hash} at ${c.tx}`).join(", ")} followed registration record ${cursor}, `
        + `but unreadable or tampered completed evidence of transaction(s) ${suspects.map(u => `${u.hash} at ${u.tx}`).join(", ")} `
        + "may have followed it too; inspect them before undoing.");
    }
    if (next.length === 0) {
      throw new Error(`Profile v1 undo refused: registration record ${registrationPath} is neither the one transaction ${hash} left `
        + "nor one reached only by Gentlesmith undos of later transactions; something outside Gentlesmith changed it. Inspect it before undoing.");
    }
    if (next.length > 1) throw new Error(`Profile v1 undo refused: transactions ${next.map(c => c.hash).join(", ")} all followed the same registration record; inspect them before undoing.`);
    const { hash: laterHash, tx } = next[0]!;
    visited.add(laterHash);
    const receiptFile = await snapshotRegular(join(tx, "undo.applied.json"), true);
    const startedFile = await snapshotRegular(join(tx, "undo.started"), true);
    if (!receiptFile.exists && !startedFile.exists) {
      // Undo runs newest first, so name the newest still-applied transaction after this one.
      let newest = laterHash;
      try {
        for (const seen = new Set([hash, laterHash]); ;) {
          const after = (await readUndoEvidence(runtimeHome, name, newest)).a.registrationSha256;
          const following = (later.get(after) ?? []).filter(candidate => !seen.has(candidate.hash));
          if (following.length !== 1 || (await snapshotRegular(join(following[0]!.tx, "undo.applied.json"), true)).exists) break;
          newest = following[0]!.hash;
          seen.add(newest);
        }
      } catch { /* unverifiable successors keep the last verified one */ }
      throw new Error(`Profile v1 undo refused: later transaction ${laterHash} on target ${name} is still applied; `
        + `undo newest first, starting with: gentlesmith v1 undo ${name} --transaction ${newest}`);
    }
    if (!receiptFile.exists) {
      throw new Error(`Profile v1 undo refused: later transaction ${laterHash} on target ${name} has an undo that started but never finished; `
        + `inspect retained evidence at ${tx} before undoing ${hash}. Automatic resume is unsupported.`);
    }
    if (!startedFile.exists) throw new Error(`Profile v1 undo refused: undo receipt for later transaction ${laterHash} has no start evidence at ${tx}; inspect it before undoing.`);
    const receipt = (await readSealedUndo(receiptFile.path)).payload;
    const started = (await readSealedUndo(startedFile.path)).payload;
    if (receipt.version !== 1 || receipt.target !== name || receipt.transactionHash !== laterHash || !validDigest(receipt.undoHash)
      || !validDigest(receipt.registrationSha256) || started.transactionHash !== laterHash || started.undoHash !== receipt.undoHash) {
      throw new Error(`Profile v1 undo refused: invalid undo receipt for later transaction ${laterHash} at ${tx}; inspect it before undoing.`);
    }
    const reviewed = await readSealedUndo(join(runtimeHome, "previews", "profile-v1-undo", `${name}-${laterHash}-${receipt.undoHash}.json`));
    if (receipt.previewSha256 !== digest(reviewed.bytes)) throw new Error(`Profile v1 undo refused: undo preview for later transaction ${laterHash} does not match its receipt.`);
    undone.push(...undoneTransactions(reviewed.payload), laterHash);
    cursor = receipt.registrationSha256;
  }
  const leftBy = (path: string) => a.files.find(file => file.path === path);
  if (!left(resources.target, leftBy(resources.target.path))) throw foreign(resources.target.path);
  if (!left(resources.destination, leftBy(resources.destination.path))) throw foreign(resources.destination.path);
  const registration = await readTargetRegistration(runtimeHome, name);
  if (!registration || registration.recordHash !== recordHash) {
    throw new Error(`Profile v1 undo refused: registration record ${registrationPath} changed while it was read; preview again.`);
  }
  const warnings = unverified.map(u => `Ignored unreadable or tampered completed evidence of transaction ${u.hash} at ${u.tx}; it names a registration record the undo chain never passes through.`);
  return { registrationBytes: record.bytes, undone, warnings };
}

function sealedUndoBytes(payload: unknown): Buffer {
  return Buffer.from(JSON.stringify({ payload, sha256: digest(JSON.stringify(payload)) }) + "\n");
}
async function readSealedUndo(path: string): Promise<{ bytes: Buffer; payload: any }> {
  const bytes = (await snapshotRegular(path)).bytes;
  const raw = JSON.parse(bytes.toString());
  if (!raw.payload || !bytes.equals(sealedUndoBytes(raw.payload))) throw new Error("Tampered Profile v1 undo evidence.");
  return { bytes, payload: raw.payload };
}

/** No partial-undo resume: once started, only a validated terminal receipt can replay. */
export async function undoCompletedProfileV1Transaction(args: UndoArguments): Promise<{
  status: "preview" | "undone" | "unchanged"; target: string; transactionHash: string; undoHash: string;
  previewPath: string; destination: string; restoreDestination: "bytes" | "absent"; undoneSince: ProfileV1UndoneSince[];
  warnings: string[]; receiptPath?: string;
}> {
  const { runtimeHome, targetName: name, transactionHash: hash } = args;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) || !validDigest(hash)
    || (args.apply && !validDigest(args.expectedUndoHash))) throw new Error("Invalid exact Profile v1 undo confirmation/selector.");
  const execute = async () => {
    const data = await readUndoEvidence(runtimeHome, name, hash);
    const { tx, j, a, assets, identities, resources, registrationBefore } = data;
    await args.validateScope(resources);
    if ((await snapshotRegular(join(tx, "rollback.started"), true)).exists) throw new Error("Coach rollback evidence cannot authorize public v1 undo.");
    const started = await snapshotRegular(join(tx, "undo.started"), true);
    const receiptPath = join(tx, "undo.applied.json");
    const terminal = await snapshotRegular(receiptPath, true);
    const previewPath = (undoHash: string) => join(runtimeHome, "previews", "profile-v1-undo", `${name}-${hash}-${undoHash}.json`);
    const result = (status: "preview" | "undone" | "unchanged", undoHash: string, undoneSince: ProfileV1UndoneSince[], warnings: string[] = []) => ({
      status, target: name, transactionHash: hash, undoHash, previewPath: previewPath(undoHash), destination: j.destination,
      restoreDestination: j.destinationExisted ? "bytes" as const : "absent" as const, undoneSince, warnings });
    if (started.exists || terminal.exists) {
      if (!started.exists || !terminal.exists) throw new Error(`Profile v1 undo interrupted/incomplete; inspect retained evidence at ${tx}. Automatic resume is unsupported.`);
      const receipt = (await readSealedUndo(terminal.path)).payload;
      const start = (await readSealedUndo(started.path)).payload;
      if (receipt.version !== 1 || receipt.target !== name || receipt.transactionHash !== hash || !validDigest(receipt.undoHash)) {
        throw new Error("Invalid completed Profile v1 undo receipt binding.");
      }
      const reviewed = await readSealedUndo(previewPath(receipt.undoHash));
      const registration = await readTargetRegistration(runtimeHome, name);
      const restoredTarget = (await readSealedUndo(join(tx, "undo.target.restored.json"))).payload;
      const restoredDestination = (await readSealedUndo(join(tx, "undo.destination.restored.json"))).payload;
      if (receipt.version !== 1 || receipt.target !== name || receipt.transactionHash !== hash || !validDigest(receipt.undoHash)
        || start.undoHash !== receipt.undoHash || start.transactionHash !== hash
        || digest(JSON.stringify(reviewed.payload)) !== receipt.undoHash || receipt.previewSha256 !== digest(reviewed.bytes)
        || reviewed.payload.transactionHash !== hash || reviewed.payload.target !== name
        || reviewed.payload.kind !== "exact-completed-profile-v1-undo" || reviewed.payload.version !== 1
        || resources.target.mode !== j.targetMode || digest(resources.target.bytes) !== j.targetBeforeSha256
        || resources.destination.exists !== j.destinationExisted || resources.destination.mode !== j.destinationMode
        || digest(resources.destination.bytes) !== j.destinationBeforeSha256
        || JSON.stringify(restoredTarget) !== JSON.stringify(signature(resources.target))
        || JSON.stringify(restoredDestination) !== JSON.stringify(signature(resources.destination))
        || JSON.stringify(assets.map(signature)) !== JSON.stringify(receipt.assets)
        || !Array.isArray(receipt.files) || [resources.target, resources.destination].some(file =>
          JSON.stringify(receipt.files.find((f: { path?: string }) => f.path === file.path)) !== JSON.stringify(signature(file)))
        || !registration || registration.recordHash !== receipt.registrationSha256
        || (args.apply && args.expectedUndoHash !== receipt.undoHash)) throw new Error("Restored Profile v1 undo receipt/resource/registration drift.");
      const undoneSince = await describeUndone(runtimeHome, name, undoneTransactions(reviewed.payload));
      return { ...result("unchanged", receipt.undoHash, undoneSince), receiptPath };
    }
    const { registrationBytes, undone, warnings } = await proveUndoBase(runtimeHome, name, hash, j.registrationPath, a, resources);
    const authority = await args.authorize(resources);
    if (!validDigest(authority.hash)) throw new Error("Invalid Profile v1 undo authority binding.");
    const payload = { version: 1, kind: "exact-completed-profile-v1-undo", target: name, transactionHash: hash,
      assets: assets.map(signature), files: [resources.target, resources.destination].map(signature),
      restore: { targetSha256: j.targetBeforeSha256, targetMode: j.targetMode, destinationExists: j.destinationExisted,
        destinationSha256: j.destinationBeforeSha256, destinationMode: j.destinationMode }, authorityHash: authority.hash,
      registrationSha256: digest(registrationBytes), undoneSince: undone };
    const undoneSince = await describeUndone(runtimeHome, name, undone);
    const undoHash = digest(JSON.stringify(payload)), path = previewPath(undoHash), previewBytes = sealedUndoBytes(payload);
    if (!args.apply) {
      await ensurePrivateDirectory(join(runtimeHome, "previews"));
      await ensurePrivateDirectory(dirname(path));
      await publishPreviewBytes(path, previewBytes, "Tampered persisted Profile v1 undo preview.");
      return result("preview", undoHash, undoneSince, warnings);
    }
    if (args.expectedUndoHash !== undoHash || !(await snapshotRegular(path)).bytes.equals(previewBytes)) {
      throw new Error("Profile v1 undo preview hash/evidence drift; preview again.");
    }
    const check = async (destination: Snapshot, target = resources.target) => {
      await assertBoundIdentities(identities);
      if (resources.originalIntent.destinationLink) await assertDestinationLinkUnchanged(resources.originalIntent.destinationLink, j.destination);
      await assertProfileV1ResourceSeparation(target, destination, []);
      for (const file of [...assets, target, destination]) await assertUnchanged(file);
      if (!(await snapshotRegular(path)).bytes.equals(previewBytes)) throw new Error("Persisted undo preview drifted before write.");
      if (!(await snapshotRegular(j.registrationPath)).bytes.equals(registrationBytes)) {
        throw new Error(`Profile v1 undo refused: registration record ${j.registrationPath} changed after the undo preview; preview again.`);
      }
    };
    await check(resources.destination);
    await authority.validateDestination();
    await durableWrite(join(tx, "undo.started"), sealedUndoBytes({ version: 1, transactionHash: hash, undoHash }), 0o600);
    await syncDir(tx);
    await testPause("GENTLESMITH_V1_TEST_PAUSE_UNDO_BEFORE_DESTINATION_MS");
    // Recheck the frozen manager evidence at the actual destination mutation, not
    // merely when preparing the inverse. Unlink is scoped to the exact created inode.
    const destinationBoundary = async () => {
      await check(resources.destination);
      await authority.validateDestination();
      await check(resources.destination);
    };
    let restoredDestination: Snapshot;
    if (j.destinationExisted) {
      restoredDestination = await atomicReplace(j.destination, resources.destinationBefore.bytes, j.destinationMode, destinationBoundary);
    } else {
      await destinationBoundary();
      await unlink(j.destination);
      await syncDir(dirname(j.destination));
      restoredDestination = await snapshotRegular(j.destination, true);
      if (restoredDestination.exists) throw new Error("Removed Profile v1 destination was recreated concurrently; undo evidence retained.");
    }
    await writeIdentityEvidence(tx, "undo.destination.restored", restoredDestination);
    const restoredTarget = await atomicReplace(j.target, resources.targetBefore.bytes, j.targetMode,
      () => check(restoredDestination));
    await writeIdentityEvidence(tx, "undo.target.restored", restoredTarget);
    for (const file of [...assets, restoredTarget, restoredDestination]) await assertUnchanged(file);
    await assertBoundIdentities(identities);
    const registration = await transitionTargetRegistration({ home: runtimeHome, name,
      previousRecord: registrationBefore.bytes, expectedRecord: registrationBytes,
      source: resources.targetBefore.bytes, final: resources.targetBefore.bytes,
      operationId: `v1-undo:${hash}:${undoHash}`, expectedIdentity: restoredTarget });
    for (const file of [...assets, restoredTarget, restoredDestination]) await assertUnchanged(file);
    if ((await readTargetRegistration(runtimeHome, name))?.recordHash !== digest(registration)) throw new Error("Restored undo registration drifted before receipt.");
    const receipt = { version: 1, target: name, transactionHash: hash, undoHash, previewSha256: digest(previewBytes),
      assets: assets.map(signature), files: [restoredTarget, restoredDestination].map(signature),
      registrationSha256: digest(registration), undoneAt: new Date().toISOString() };
    await durableWrite(receiptPath, sealedUndoBytes(receipt), 0o600);
    await syncDir(tx);
    return { ...result("undone", undoHash, undoneSince, warnings), receiptPath };
  };
  return args.apply ? withTargetRegistrationLock(runtimeHome, execute) : execute();
}

async function publishPreviewBytes(path: string, bytes: Buffer, mismatchMessage: string): Promise<void> {
  // A repeat of a reviewed preview must not need a new inode or free space.
  const existing = await snapshotRegular(path, true);
  if (existing.exists) {
    if (!existing.bytes.equals(bytes)) throw new Error(mismatchMessage);
    return;
  }
  const temporary = join(dirname(path), `.preview-${randomUUID()}.tmp`);
  try {
    // Publish only complete, flushed bytes. A hard link is create-only: unlike
    // rename, it cannot replace an existing preview or hide tampering.
    await durableWrite(temporary, bytes, 0o600);
    try { await link(temporary, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await snapshotRegular(path)).bytes.equals(bytes)) throw new Error(mismatchMessage);
    }
    await syncDir(dirname(path));
  } finally { await rm(temporary, { force: true }); }
}
