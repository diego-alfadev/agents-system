import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";
import { exactProfileScalarEdit } from "../domain/write-footprint";
import { snapshotRegular } from "../adapters/regular-file-snapshot";

const SCOPE = "profile-scalar-only" as const;
const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function targetName(name: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) throw new Error("Invalid installed target name.");
}
function confirmed(hash: string): void {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Explicit preview hash confirmation is required.");
}

interface DirectoryIdentity { path: string; dev: number; ino: number; }
export interface TargetResource {
  runtimePath: string;
  root: DirectoryIdentity;
  targetDirectory: DirectoryIdentity;
  canonicalPath: string;
  dev: number; ino: number; mode: number; mtimeMs: number; ctimeMs: number;
  sha256: string; byteLength: number;
}
interface AdoptionIntent {
  version: 1; target: string; scope: typeof SCOPE; resource: TargetResource;
  sourceBase64: string; previousRecordBase64: string | null; rollbackHistory: string;
}
export interface TargetAdoptionPreview extends AdoptionIntent { previewHash: string; previewPath: string; }
interface Registration {
  version: 1; target: string; scope: typeof SCOPE; kind: "creation" | "adoption" | "binding";
  resource: TargetResource; previewHash: string | null;
  previousRecordBase64?: string; transitionHash?: string;
}
export interface TargetRegistrationProof extends Registration { recordPath: string; recordHash: string; }
interface Receipt { version: 1; previewHash: string; recordBase64: string; backupSha256: string; }
interface RollbackReceipt { version: 1; previewHash: string; recordSha256: string; restoredSha256: string; }

// These are local corruption/drift seals, not signatures or historical ownership proof.
function sealed(payload: unknown): Buffer {
  return Buffer.from(JSON.stringify({ payload, sha256: digest(JSON.stringify(payload)) }) + "\n");
}
function unseal<T>(bytes: Buffer): T {
  const raw = JSON.parse(bytes.toString("utf8"));
  if (!raw || !raw.payload || raw.sha256 !== digest(JSON.stringify(raw.payload)) || !bytes.equals(sealed(raw.payload))) {
    throw new Error("Invalid or tampered target authority record.");
  }
  return raw.payload as T;
}
function decoded(value: string): Buffer {
  if (typeof value !== "string") throw new Error("Invalid target authority bytes.");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error("Invalid target authority byte encoding.");
  return bytes;
}
async function directory(path: string): Promise<DirectoryIdentity> {
  const canonical = await realpath(path);
  const before = await lstat(canonical);
  const after = await lstat(await realpath(path));
  if (!before.isDirectory() || !after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino
    || canonical !== await realpath(path)) throw new Error("Target root identity drift.");
  return { path: canonical, dev: before.dev, ino: before.ino };
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep);
}
async function roots(home: string) {
  const runtimePath = resolve(home);
  const root = await directory(runtimePath);
  const targetDirectory = await directory(join(runtimePath, "targets"));
  if (!inside(root.path, targetDirectory.path)) throw new Error("Target directory alias escape.");
  return { runtimePath, root, targetDirectory };
}
function validTarget(bytes: Buffer): void {
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("Target definition must be valid UTF-8 YAML."); }
  const doc = parseDocument(source);
  if (doc.errors.length || !isMap(doc.contents)) throw new Error("Target definition must be a valid YAML mapping.");
  const profile = doc.contents.get("profile", true);
  const value = doc.toJS();
  if (!isScalar(profile) || typeof profile.value !== "string" || !profile.value
    || typeof value.agent !== "string" || !value.agent || typeof value.destination !== "string" || !value.destination
    || !["managed-block", "prepend", "per-fragment", "opencode-agent"].includes(value.mode)) {
    throw new Error("Target definition requires a direct string profile scalar and valid target fields.");
  }
}
async function inspect(home: string, name: string): Promise<{ resource: TargetResource; bytes: Buffer }> {
  targetName(name);
  const identity = await roots(home);
  const lexical = join(identity.runtimePath, "targets", `${name}.yaml`);
  const canonicalPath = await realpath(lexical);
  if (canonicalPath !== join(identity.targetDirectory.path, `${name}.yaml`)) throw new Error("Target alias escape or substitution.");
  const snapshot = await snapshotRegular(lexical);
  validTarget(snapshot.bytes);
  if (!same(identity, await roots(home)) || canonicalPath !== await realpath(lexical)) throw new Error("Target root identity drift.");
  return { resource: { ...identity, canonicalPath, dev: snapshot.dev, ino: snapshot.ino, mode: snapshot.mode,
    mtimeMs: snapshot.mtimeMs, ctimeMs: snapshot.ctimeMs, sha256: digest(snapshot.bytes), byteLength: snapshot.bytes.length }, bytes: snapshot.bytes };
}

async function syncDirectory(path: string): Promise<void> {
  const fd = await open(path, "r");
  try { await fd.sync(); } finally { await fd.close(); }
}
async function privateDirectory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); await syncDirectory(dirname(path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe target authority directory.");
}
async function store(home: string) {
  const root = await directory(resolve(home));
  const base = join(root.path, ".target-authority");
  await privateDirectory(base);
  for (const child of ["records", "previews", "receipts", "backups", "rollbacks"]) await privateDirectory(join(base, child));
  return base;
}
type TransactionLock = { targetName: string; lockToken: string };
async function locked<T>(home: string, action: (base: string) => Promise<T>, transaction?: TransactionLock): Promise<T> {
  const identity = await directory(resolve(home));
  const base = await store(home);
  const lockPath = join(base, ".lock");
  const fd = await open(lockPath, "wx", 0o600).catch(() => { throw new Error("Target authority is locked; inspect retained lock before retrying."); });
  try {
    await fd.writeFile(transaction ? JSON.stringify({ version: 1, kind: "profile-v1", ownerPid: process.pid, ...transaction }) + "\n" : `${process.pid}\n`); await fd.sync();
    if (!same(identity, await directory(resolve(home)))) throw new Error("Runtime root drift before lock.");
    return await action(base);
  } finally { await fd.close(); await rm(lockPath); await syncDirectory(base); }
}
async function optional(path: string): Promise<Buffer | null> {
  try { return (await snapshotRegular(path)).bytes; }
  catch (error) { if (missing(error)) return null; throw error; }
}
async function durable(path: string, bytes: Buffer): Promise<void> {
  const fd = await open(path, "wx", 0o600);
  try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
  await syncDirectory(dirname(path));
}
async function immutable(path: string, bytes: Buffer): Promise<void> {
  const current = await optional(path);
  if (current) {
    if (!current.equals(bytes)) throw new Error("Existing immutable target authority artifact is malformed or tampered.");
  } else await durable(path, bytes);
}
async function replace(path: string, bytes: Buffer | null, check: () => Promise<void>): Promise<void> {
  const temp = join(dirname(path), `.registration-${randomUUID()}.tmp`);
  try {
    if (bytes) await durable(temp, bytes);
    await check();
    if (bytes) await rename(temp, path);
    else await rm(path, { force: true });
    await syncDirectory(dirname(path));
  } finally { await rm(temp, { force: true }); }
}
function paths(base: string, name: string, hash: string) {
  return { record: join(base, "records", `${name}.json`), preview: join(base, "previews", `${name}-${hash}.json`),
    receipt: join(base, "receipts", `${name}-${hash}.json`), backup: join(base, "backups", `${name}-${hash}.json`),
    rollback: join(base, "rollbacks", `${name}-${hash}.json`) };
}
function checkRegistration(bytes: Buffer, name: string): Registration {
  const r = unseal<Registration>(bytes);
  if (r.version !== 1 || r.target !== name || r.scope !== SCOPE || !["creation", "adoption", "binding"].includes(r.kind)
    || (r.kind !== "adoption" ? r.previewHash !== null : typeof r.previewHash !== "string" || !/^[a-f0-9]{64}$/.test(r.previewHash))) {
    throw new Error("Invalid target registration scope or binding.");
  }
  const expected: Registration = { version: 1, target: name, scope: SCOPE, kind: r.kind, resource: r.resource, previewHash: r.previewHash,
    ...(r.kind === "binding" ? { previousRecordBase64: r.previousRecordBase64, transitionHash: r.transitionHash } : {}) };
  if (r.kind === "binding" && (typeof r.previousRecordBase64 !== "string" || typeof r.transitionHash !== "string"
    || !/^[a-f0-9]{64}$/.test(r.transitionHash))) throw new Error("Invalid target binding registration.");
  if (!same(r, expected)) throw new Error("Invalid target registration schema.");
  return r;
}
async function history(base: string, name: string): Promise<string> {
  const selected = new RegExp(`^${name}-[a-f0-9]{64}\\.json$`);
  const files = (await readdir(join(base, "rollbacks"))).filter(f => selected.test(f)).sort();
  const entries = [];
  for (const file of files) {
    const bytes = (await snapshotRegular(join(base, "rollbacks", file))).bytes;
    const r = unseal<RollbackReceipt>(bytes);
    confirmed(r.previewHash);
    if (file !== `${name}-${r.previewHash}.json`) throw new Error("Invalid rollback history.");
    entries.push(digest(bytes));
  }
  return digest(JSON.stringify(entries));
}
async function currentIntent(base: string, home: string, name: string): Promise<AdoptionIntent> {
  const { resource, bytes } = await inspect(home, name);
  const previous = await optional(join(base, "records", `${name}.json`));
  if (previous) checkRegistration(previous, name);
  return { version: 1, target: name, scope: SCOPE, resource, sourceBase64: bytes.toString("base64"),
    previousRecordBase64: previous?.toString("base64") ?? null, rollbackHistory: await history(base, name) };
}
async function readPreview(base: string, home: string, name: string, hash: string): Promise<AdoptionIntent> {
  const raw = (await snapshotRegular(paths(base, name, hash).preview)).bytes;
  const p = unseal<AdoptionIntent>(raw);
  if (p.version !== 1 || p.target !== name || p.scope !== SCOPE || digest(JSON.stringify(p)) !== hash
    || p.resource?.runtimePath !== resolve(home) || digest(decoded(p.sourceBase64)) !== p.resource.sha256) {
    throw new Error("Invalid target adoption preview binding.");
  }
  // Rebuild the closed schema; extra fields or malformed identity fail in the fresh comparison.
  const expected: AdoptionIntent = { version: 1, target: name, scope: SCOPE, resource: p.resource, sourceBase64: p.sourceBase64,
    previousRecordBase64: p.previousRecordBase64, rollbackHistory: p.rollbackHistory };
  if (!same(p, expected)) throw new Error("Invalid target adoption preview schema.");
  if (p.previousRecordBase64 !== null) checkRegistration(decoded(p.previousRecordBase64), name);
  return p;
}
function registration(p: AdoptionIntent, hash: string): Buffer {
  return sealed({ version: 1, target: p.target, scope: SCOPE, kind: "adoption", resource: p.resource, previewHash: hash } satisfies Registration);
}
function backup(p: AdoptionIntent): Buffer { return Buffer.from(JSON.stringify(p.previousRecordBase64) + "\n"); }
async function evidence(base: string, home: string, name: string, hash: string) {
  const p = await readPreview(base, home, name, hash);
  const locations = paths(base, name, hash);
  const record = registration(p, hash);
  const before = backup(p);
  const expected: Receipt = { version: 1, previewHash: hash, recordBase64: record.toString("base64"), backupSha256: digest(before) };
  if (!same(unseal<Receipt>((await snapshotRegular(locations.receipt)).bytes), expected)
    || !(await snapshotRegular(locations.backup)).bytes.equals(before)) throw new Error("Tampered target adoption receipt or backup.");
  return { p, locations, record, previous: p.previousRecordBase64 === null ? null : decoded(p.previousRecordBase64) };
}
async function assertResource(home: string, name: string, resource: TargetResource): Promise<void> {
  if (!same((await inspect(home, name)).resource, resource)) throw new Error("Target source or canonical identity drift; preview again.");
}
async function assertRecord(path: string, expected: Buffer | null): Promise<void> {
  const current = await optional(path);
  if (current === null ? expected !== null : expected === null || !current.equals(expected)) {
    throw new Error("Target registration drift; refusing replacement.");
  }
}

export async function previewTargetAdoption(home: string, name: string): Promise<TargetAdoptionPreview> {
  targetName(name);
  // Validate before creating preview bookkeeping for a nonexistent/unsafe selection.
  await inspect(home, name);
  return locked(home, async base => {
    const p = await currentIntent(base, home, name);
    const previewHash = digest(JSON.stringify(p));
    const previewPath = paths(base, name, previewHash).preview;
    await immutable(previewPath, sealed(p));
    return { ...p, previewHash, previewPath };
  });
}

export async function applyTargetAdoption(home: string, name: string, hash: string) {
  targetName(name); confirmed(hash);
  return locked(home, async base => {
    const p = await readPreview(base, home, name, hash);
    const locations = paths(base, name, hash);
    const record = registration(p, hash);
    const previous = p.previousRecordBase64 === null ? null : decoded(p.previousRecordBase64);
    await assertResource(home, name, p.resource);
    if (await optional(locations.rollback)) throw new Error("This adoption was rolled back; create a new preview.");
    const receipt = await optional(locations.receipt);
    if (receipt) {
      await evidence(base, home, name, hash);
      if ((await optional(locations.record))?.equals(record)) {
        return { changed: false, backupPath: locations.backup, receiptPath: locations.receipt };
      }
    } else if (!same(p, await currentIntent(base, home, name))) throw new Error("Target adoption preview drift; preview again.");
    await assertRecord(locations.record, previous);
    await immutable(locations.backup, backup(p));
    await immutable(locations.receipt, sealed({ version: 1, previewHash: hash, recordBase64: record.toString("base64"),
      backupSha256: digest(backup(p)) } satisfies Receipt));
    // Receipt/backup are durable before the sole mutable resource. An interrupted
    // prepared operation is replayable; no record means no granted authority.
    await replace(locations.record, record, async () => {
      await assertResource(home, name, p.resource); await assertRecord(locations.record, previous);
    });
    return { changed: true, backupPath: locations.backup, receiptPath: locations.receipt };
  });
}

export async function rollbackTargetAdoption(home: string, name: string, hash: string, apply: boolean) {
  targetName(name); confirmed(hash);
  return locked(home, async base => {
    const { p, locations, record, previous } = await evidence(base, home, name, hash);
    await assertResource(home, name, p.resource);
    const rollback = sealed({ version: 1, previewHash: hash, recordSha256: digest(record),
      restoredSha256: digest(previous ?? "") } satisfies RollbackReceipt);
    const existing = await optional(locations.rollback);
    if (existing && !existing.equals(rollback)) throw new Error("Tampered adoption rollback receipt.");
    const current = await optional(locations.record);
    const alreadyRestored = current === null ? previous === null : previous !== null && current.equals(previous);
    if (existing && alreadyRestored) return { changed: false, recordPath: locations.record };
    await assertRecord(locations.record, record);
    if (!apply) return { changed: false, recordPath: locations.record };
    // Durable rollback marker revokes this adoption even after interruption.
    // If restoration was interrupted, exact replay restores only this record.
    await immutable(locations.rollback, rollback);
    await replace(locations.record, previous, async () => {
      await assertResource(home, name, p.resource); await assertRecord(locations.record, record);
    });
    return { changed: true, recordPath: locations.record };
  });
}

export async function createTargetDefinition(home: string, name: string, bytes: Buffer): Promise<void> {
  targetName(name); validTarget(bytes);
  return locked(home, async base => {
    const before = await roots(home);
    const path = join(before.runtimePath, "targets", `${name}.yaml`);
    const recordPath = join(base, "records", `${name}.json`);
    const previous = await optional(recordPath);
    if (previous) {
      const old = checkRegistration(previous, name);
      if (old.resource.runtimePath !== before.runtimePath || !same(old.resource.root, before.root)
        || !same(old.resource.targetDirectory, before.targetDirectory)
        || old.resource.canonicalPath !== join(before.targetDirectory.path, `${name}.yaml`)) {
        throw new Error("Stale registration belongs to a different canonical resource; inspect it before recreation.");
      }
    }
    const fd = await open(path, "wx", 0o600);
    try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
    await syncDirectory(before.targetDirectory.path);
    const { resource, bytes: actual } = await inspect(home, name);
    if (!actual.equals(bytes) || !same(before, await roots(home))) throw new Error("New target drift before creation registration.");
    const record = sealed({ version: 1, target: name, scope: SCOPE, kind: "creation", resource, previewHash: null } satisfies Registration);
    // `wx` proved a new resource, not authority over any existing YAML. Preserve
    // stale same-resource registration on explicit remove/add re-creation.
    if (previous) await immutable(join(base, "backups", `${name}-creation-${digest(record)}.json`), previous);
    await replace(recordPath, record, async () => {
      await assertResource(home, name, resource); await assertRecord(recordPath, previous);
    });
  });
}

/** Local, exact-resource registration only. Call afresh under the future binding
 * writer's lock; this does not authorize a YAML rewrite or destination edit. */
export async function readTargetRegistration(home: string, name: string): Promise<TargetRegistrationProof | null> {
  targetName(name);
  const root = await directory(resolve(home));
  const base = join(root.path, ".target-authority");
  try { await lstat(base); } catch (error) { if (missing(error)) return null; throw error; }
  // Readers never create state and reject aliased bookkeeping directories.
  for (const path of [base, ...["records", "previews", "receipts", "backups", "rollbacks"].map(c => join(base, c))]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe target authority directory.");
  }
  const recordPath = join(base, "records", `${name}.json`);
  const bytes = await optional(recordPath);
  if (!bytes) return null;
  const r = checkRegistration(bytes, name);
  await assertResource(home, name, r.resource);
  await validateRegistrationEvidence(base, home, name, bytes);
  return { ...r, recordPath, recordHash: digest(bytes) };
}


/** Shares the adoption lock. A lock is serialization, never authorization. */
export async function withTargetRegistrationLock<T>(home: string, action: () => Promise<T>, transaction?: TransactionLock): Promise<T> {
  return locked(home, action, transaction);
}

async function validateRegistrationEvidence(base: string, home: string, name: string, bytes: Buffer, depth = 0): Promise<Registration> {
  if (depth > 128) throw new Error("Target registration chain exceeds supported history.");
  const r = checkRegistration(bytes, name);
  if (r.kind === "adoption") {
    const e = await evidence(base, home, name, r.previewHash!);
    if (!bytes.equals(e.record) || await optional(e.locations.rollback)) throw new Error("Adoption record is invalid or revoked.");
  } else if (r.kind === "binding") {
    const previousBytes = decoded(r.previousRecordBase64!);
    const previous = await validateRegistrationEvidence(base, home, name, previousBytes, depth + 1);
    const receipt = (await snapshotRegular(join(base, "receipts", `${name}-binding-${r.transitionHash}.json`))).bytes;
    const t = unseal<{ version: number; target: string; previousRecordBase64: string; sourceBase64: string; finalBase64: string; resource: TargetResource; operationId: string }>(receipt);
    if (digest(JSON.stringify(t)) !== r.transitionHash || t.version !== 1 || t.target !== name
      || t.previousRecordBase64 !== r.previousRecordBase64 || !same(t.resource, r.resource)
      || digest(decoded(t.sourceBase64)) !== previous.resource.sha256 || digest(decoded(t.finalBase64)) !== r.resource.sha256
      || !same(previous.resource.root, r.resource.root) || !same(previous.resource.targetDirectory, r.resource.targetDirectory)
      || previous.resource.runtimePath !== r.resource.runtimePath || previous.resource.canonicalPath !== r.resource.canonicalPath
      || !scalarTransition(decoded(t.sourceBase64), decoded(t.finalBase64))) throw new Error("Invalid target binding transition evidence.");
  }
  return r;
}
function scalarTransition(before: Buffer, after: Buffer): boolean {
  if (before.equals(after)) return true; // compensation can restore bytes into a fresh inode
  try {
    const a = new TextDecoder("utf-8", { fatal: true }).decode(before);
    const b = new TextDecoder("utf-8", { fatal: true }).decode(after);
    const oldProfile = parseDocument(a).get("profile"), newProfile = parseDocument(b).get("profile");
    return typeof oldProfile === "string" && typeof newProfile === "string"
      && exactProfileScalarEdit(a, b, oldProfile, newProfile);
  } catch { return false; }
}

/** Called under the shared lock after the filesystem transaction has written the
 * proven scalar (or restored the verified backup). Durable transition evidence
 * precedes the record; an interruption leaves registration stale, never broader. */
export async function transitionTargetRegistration(args: {
  home: string; name: string; previousRecord: Buffer; expectedRecord: Buffer;
  source: Buffer; final: Buffer; operationId: string;
  expectedIdentity: Pick<TargetResource, "dev" | "ino" | "mode" | "mtimeMs" | "ctimeMs">;
}): Promise<Buffer> {
  const { home, name, previousRecord, expectedRecord, source, final, operationId, expectedIdentity } = args;
  const identity = await roots(home), base = join(identity.root.path, ".target-authority");
  const previous = await validateRegistrationEvidence(base, home, name, previousRecord);
  const recordPath = join(base, "records", `${name}.json`);
  await assertRecord(recordPath, expectedRecord);
  const { resource, bytes } = await inspect(home, name);
  if (["dev", "ino", "mode", "mtimeMs", "ctimeMs"].some(key => resource[key as keyof TargetResource] !== expectedIdentity[key as keyof typeof expectedIdentity])
    || digest(source) !== previous.resource.sha256 || !bytes.equals(final) || !scalarTransition(source, final)
    || !same(previous.resource.root, resource.root) || !same(previous.resource.targetDirectory, resource.targetDirectory)
    || previous.resource.runtimePath !== resource.runtimePath || previous.resource.canonicalPath !== resource.canonicalPath) {
    throw new Error("Target registration transition is not the proven exact-resource scalar edit.");
  }
  const t = { version: 1, target: name, previousRecordBase64: previousRecord.toString("base64"),
    sourceBase64: source.toString("base64"), finalBase64: final.toString("base64"), resource, operationId };
  const transitionHash = digest(JSON.stringify(t));
  const record = sealed({ version: 1, target: name, scope: SCOPE, kind: "binding", resource, previewHash: null,
    previousRecordBase64: t.previousRecordBase64, transitionHash } satisfies Registration);
  await immutable(join(base, "receipts", `${name}-binding-${transitionHash}.json`), sealed(t));
  await replace(recordPath, record, async () => { await assertRecord(recordPath, expectedRecord); await assertResource(home, name, resource); });
  return record;
}

/** Explicit crash recovery only; ordinary apply never removes a retained lock. */
export async function withTargetRegistrationRecoveryLock<T>(home: string, ownerPid: number, action: () => Promise<T>, transaction?: TransactionLock): Promise<T> {
  const root = await directory(resolve(home));
  const path = join(root.path, ".target-authority", ".lock");
  const lock = await snapshotRegular(path, true);
  if (lock.exists) {
    const pid = transaction ? ownerPid : Number(lock.bytes.toString().trim());
    if (transaction && !same(JSON.parse(lock.bytes.toString()), { version: 1, kind: "profile-v1", ownerPid, ...transaction })) {
      throw new Error("Retained target authority lock does not match this transaction token.");
    }
    if (!Number.isInteger(pid) || pid <= 0 || pid !== ownerPid) throw new Error("Retained target authority lock does not belong to this transaction; inspect it before recovery.");
    try { process.kill(pid, 0); throw new Error("Target authority lock owner is still running."); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    const fresh = await snapshotRegular(path);
    if (fresh.dev !== lock.dev || fresh.ino !== lock.ino || !fresh.bytes.equals(lock.bytes)
      || !same(root, await directory(resolve(home)))) throw new Error("Target recovery lock drift.");
    await rm(path); await syncDirectory(dirname(path));
  }
  return locked(home, action);
}
