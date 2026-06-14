import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

interface MigrationPreviewRecord {
  target: string;
  sourcePath: string;
  sourceSha256: string;
  strategy: string;
}

interface DraftReview {
  migrationPreviews?: MigrationPreviewRecord[];
}

interface MigrationTransaction {
  schemaVersion: 1;
  id: string;
  target: string;
  sourcePath: string;
  previewPath: string;
  backupPath: string;
  beforeSha256: string;
  appliedSha256: string;
  createdAt: string;
  status: "prepared" | "applying" | "applied" | "rolling-back" | "rolled-back";
  rolledBackAt?: string;
}

export interface ApplyProfileMigrationInput {
  draftDir: string;
  target: string;
  runtimeHome: string;
  homeDir: string;
  apply: boolean;
}

export interface ApplyProfileMigrationResult {
  target: string;
  sourcePath: string;
  previewPath: string;
  applied: boolean;
  transactionId?: string;
  backupPath?: string;
}

export interface RollbackProfileMigrationInput {
  transactionId: string;
  runtimeHome: string;
  homeDir: string;
  apply: boolean;
}

export interface RollbackProfileMigrationResult {
  transactionId: string;
  target: string;
  sourcePath: string;
  backupPath: string;
  rolledBack: boolean;
}

export async function applyProfileMigration(
  input: ApplyProfileMigrationInput,
): Promise<ApplyProfileMigrationResult> {
  requireSafeName(input.target, "target");
  const draftDir = await realpath(resolve(input.draftDir));
  const reviewPath = await resolveExistingInside(draftDir, "draft-review.json", "draft review");
  const review = JSON.parse(await readFile(reviewPath, "utf8")) as DraftReview;
  const matches = (review.migrationPreviews ?? []).filter((item) => item.target === input.target);
  if (matches.length !== 1) {
    throw new Error(`Draft must contain exactly one migration preview for target ${input.target}.`);
  }
  const record = matches[0];
  if (!/^[a-f0-9]{64}$/i.test(record.sourceSha256)) {
    throw new Error(`Draft migration for ${input.target} has no valid source hash.`);
  }

  await assertLexicalInstructionPath(input.target, input.homeDir, record.sourcePath);
  const sourcePath = await resolveExistingInside(
    await realpath(resolve(input.homeDir)),
    record.sourcePath,
    "live instruction path",
  );
  await assertRecognizedInstructionPath(input.target, input.homeDir, sourcePath);
  const previewPath = await resolveExistingInside(
    draftDir,
    join("migration-previews", `${input.target}.md`),
    "migration preview",
  );
  const current = await readFile(sourcePath);
  if (sha256(current) !== record.sourceSha256) {
    throw new Error(
      `Refusing migration: ${sourcePath} changed since the draft was created. Regenerate the draft.`,
    );
  }
  const preview = await readFile(previewPath);
  if (
    !preview.toString("utf8").startsWith(
      `<!-- gentlesmith-migration-preview target=${input.target} -->\n`,
    )
  ) {
    throw new Error(`Invalid migration preview marker for target ${input.target}.`);
  }

  const result: ApplyProfileMigrationResult = {
    target: input.target,
    sourcePath: resolve(record.sourcePath),
    previewPath,
    applied: false,
  };
  if (!input.apply) return result;

  const releaseLock = await acquireMigrationLock(input.runtimeHome, sourcePath);
  try {
    return await applyMigrationTransaction({
      input,
      record,
      result,
      sourcePath,
      previewPath,
      current,
      preview,
    });
  } finally {
    await releaseLock();
  }
}

async function applyMigrationTransaction(context: {
  input: ApplyProfileMigrationInput;
  record: MigrationPreviewRecord;
  result: ApplyProfileMigrationResult;
  sourcePath: string;
  previewPath: string;
  current: Buffer;
  preview: Buffer;
}): Promise<ApplyProfileMigrationResult> {
  const { input, record, result, sourcePath, previewPath, current, preview } = context;
  const transactionId = createTransactionId(input.target);
  const transactionsRoot = join(input.runtimeHome, "backups", "profile-migrations");
  await assertNoSymlinkedAncestors(transactionsRoot);
  await mkdir(transactionsRoot, { recursive: true });
  await assertNoSymlinkedAncestors(transactionsRoot);
  const transactionDir = join(transactionsRoot, transactionId);
  await mkdir(transactionDir);
  await syncDirectory(transactionsRoot);
  const backupPath = join(transactionDir, "before.md");
  const transactionPath = join(transactionDir, "transaction.json");
  await writeExclusive(backupPath, current);
  const sourceMode = (await stat(sourcePath)).mode;
  const transaction: MigrationTransaction = {
    schemaVersion: 1,
    id: transactionId,
    target: input.target,
    sourcePath: resolve(record.sourcePath),
    previewPath,
    backupPath,
    beforeSha256: record.sourceSha256,
    appliedSha256: sha256(preview),
    createdAt: new Date().toISOString(),
    status: "prepared",
  };
  await writeExclusive(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
  await syncDirectory(transactionDir);

  transaction.status = "applying";
  await atomicWriteJson(transactionPath, transaction);
  try {
    await atomicReplace(sourcePath, preview, sourceMode, record.sourceSha256);
  } catch (error) {
    if (sha256(await readFile(sourcePath)) === transaction.appliedSha256) {
      throw new Error(
        `Migration was written but durability confirmation failed. ` +
        `Recover with: gentlesmith coach rollback --transaction ${transactionId}. ` +
        `Cause: ${errorMessage(error)}`,
      );
    }
    throw error;
  }
  transaction.status = "applied";
  try {
    await atomicWriteJson(transactionPath, transaction);
  } catch (error) {
    throw new Error(
      `Migration was written but transaction finalization failed. ` +
      `Recover with: gentlesmith coach rollback --transaction ${transactionId}. ` +
      `Cause: ${errorMessage(error)}`,
    );
  }

  return {
    ...result,
    applied: true,
    transactionId,
    backupPath,
  };
}

export async function rollbackProfileMigration(
  input: RollbackProfileMigrationInput,
): Promise<RollbackProfileMigrationResult> {
  requireSafeName(input.transactionId, "transaction id");
  const transactionsRoot = join(input.runtimeHome, "backups", "profile-migrations");
  const transactionPath = await resolveExistingInside(
    await realpath(transactionsRoot),
    join(input.transactionId, "transaction.json"),
    "migration transaction",
  );
  const transaction = JSON.parse(
    await readFile(transactionPath, "utf8"),
  ) as MigrationTransaction;
  if (transaction.id !== input.transactionId || transaction.schemaVersion !== 1) {
    throw new Error(`Invalid migration transaction: ${input.transactionId}.`);
  }
  if (transaction.status === "rolled-back") {
    throw new Error(`Migration transaction ${input.transactionId} was already rolled back.`);
  }

  await assertLexicalInstructionPath(
    transaction.target,
    input.homeDir,
    transaction.sourcePath,
  );
  const sourcePath = await resolveExistingInside(
    await realpath(resolve(input.homeDir)),
    transaction.sourcePath,
    "live instruction path",
  );
  const transactionDir = dirname(transactionPath);
  const backupPath = await resolveExistingInside(
    transactionDir,
    "before.md",
    "migration backup",
  );
  await assertRecognizedInstructionPath(transaction.target, input.homeDir, sourcePath);
  const releaseLock = input.apply
    ? await acquireMigrationLock(input.runtimeHome, sourcePath)
    : undefined;
  try {
    const current = await readFile(sourcePath);
    if (
      transaction.status === "rolling-back" &&
      sha256(current) === transaction.beforeSha256
    ) {
      transaction.status = "rolled-back";
      transaction.rolledBackAt ??= new Date().toISOString();
      await atomicWriteJson(transactionPath, transaction);
      return {
        transactionId: input.transactionId,
        target: transaction.target,
        sourcePath,
        backupPath,
        rolledBack: true,
      };
    }
    if (
      transaction.status === "applying" &&
      sha256(current) === transaction.beforeSha256
    ) {
      throw new Error(
        `Migration transaction ${input.transactionId} did not modify the live file.`,
      );
    }
    if (sha256(current) !== transaction.appliedSha256) {
      throw new Error(
        `Refusing rollback: ${sourcePath} changed since this migration was applied.`,
      );
    }
    const backup = await readFile(backupPath);
    if (sha256(backup) !== transaction.beforeSha256) {
      throw new Error(`Refusing rollback: backup integrity check failed for ${input.transactionId}.`);
    }

    const result: RollbackProfileMigrationResult = {
      transactionId: input.transactionId,
      target: transaction.target,
      sourcePath,
      backupPath,
      rolledBack: false,
    };
    if (!input.apply) return result;

    transaction.status = "rolling-back";
    await atomicWriteJson(transactionPath, transaction);
    try {
      await atomicReplace(
        sourcePath,
        backup,
        (await stat(sourcePath)).mode,
        transaction.appliedSha256,
      );
    } catch (error) {
      if (sha256(await readFile(sourcePath)) === transaction.beforeSha256) {
        throw new Error(
          `Rollback restored the file but durability confirmation failed. ` +
          `Re-run: gentlesmith coach rollback --transaction ${input.transactionId} --apply. ` +
          `Cause: ${errorMessage(error)}`,
        );
      }
      throw error;
    }
    transaction.status = "rolled-back";
    transaction.rolledBackAt = new Date().toISOString();
    await atomicWriteJson(transactionPath, transaction);
    return { ...result, rolledBack: true };
  } finally {
    await releaseLock?.();
  }
}

async function atomicReplace(
  path: string,
  content: Uint8Array,
  mode: number,
  expectedSha256: string,
): Promise<void> {
  const pathStat = await lstat(path);
  if (!pathStat.isFile()) throw new Error(`Refusing to replace non-file path: ${path}`);
  const tempPath = join(dirname(path), `.${process.pid}-${crypto.randomUUID()}.gentlesmith.tmp`);
  try {
    const handle = await open(tempPath, "wx", mode);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (sha256(await readFile(path)) !== expectedSha256) {
      throw new Error(`Refusing write: ${path} changed while preparing the transaction.`);
    }
    await rename(tempPath, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const tempPath = `${path}.${process.pid}-${crypto.randomUUID()}.tmp`;
  try {
    await writeExclusive(tempPath, `${JSON.stringify(value, null, 2)}\n`);
    await rename(tempPath, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

async function writeExclusive(path: string, content: string | Uint8Array): Promise<void> {
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function resolveExistingInside(root: string, path: string, label: string): Promise<string> {
  const rootPath = resolve(root);
  const candidate = resolve(rootPath, path);
  const resolvedRoot = await realpath(rootPath);
  const resolved = await realpath(candidate);
  assertInside(resolvedRoot, resolved, label);
  return resolved;
}

function assertInside(root: string, candidate: string, label: string): void {
  const relation = relative(root, candidate);
  if (relation === ".." || relation.split(/[\\/]+/)[0] === ".." || isAbsolute(relation)) {
    throw new Error(`${label} must remain inside ${root}.`);
  }
}

function requireSafeName(value: string, label: string): void {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(value)) {
    throw new Error(`${label} must be a portable name without path separators.`);
  }
}

async function assertRecognizedInstructionPath(
  target: string,
  homeDir: string,
  sourcePath: string,
): Promise<void> {
  const relativePaths: Record<string, string[]> = {
    claude: [".claude/CLAUDE.md", ".claude/AGENTS.md"],
    codex: [".codex/AGENTS.md", ".codex/agents.md"],
    gemini: [".gemini/GEMINI.md", ".gemini/AGENTS.md"],
    opencode: [".config/opencode/AGENTS.md"],
  };
  const candidates = relativePaths[target];
  if (!candidates) {
    throw new Error(`No recognized instruction paths are defined for target ${target}.`);
  }
  const recognized = new Set<string>();
  for (const candidate of candidates) {
    try {
      recognized.add(await realpath(join(homeDir, candidate)));
    } catch {
      // Missing aliases are allowed; the resolved source still has to match one that exists.
    }
  }
  if (!recognized.has(sourcePath)) {
    throw new Error(`${sourcePath} is not a recognized ${target} instruction file.`);
  }
}

async function assertLexicalInstructionPath(
  target: string,
  homeDir: string,
  sourcePath: string,
): Promise<void> {
  assertInside(resolve(homeDir), resolve(sourcePath), "live instruction path");
  const relativePaths: Record<string, string[]> = {
    claude: [".claude/CLAUDE.md", ".claude/AGENTS.md"],
    codex: [".codex/AGENTS.md", ".codex/agents.md"],
    gemini: [".gemini/GEMINI.md", ".gemini/AGENTS.md"],
    opencode: [".config/opencode/AGENTS.md"],
  };
  const candidates = relativePaths[target]?.map((path) => resolve(homeDir, path));
  if (!candidates?.includes(resolve(sourcePath))) {
    throw new Error(`${sourcePath} is not a recognized ${target} instruction file.`);
  }
  if ((await lstat(resolve(sourcePath))).isSymbolicLink()) {
    throw new Error(`Refusing symlinked ${target} instruction file: ${sourcePath}`);
  }
}

async function assertNoSymlinkedAncestors(path: string): Promise<void> {
  let current = resolve(path);
  while (true) {
    try {
      if ((await lstat(current)).isSymbolicLink() && !isTrustedSystemAlias(current)) {
        throw new Error(`Refusing symlinked transaction path: ${current}`);
      }
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

async function acquireMigrationLock(
  runtimeHome: string,
  sourcePath: string,
): Promise<() => Promise<void>> {
  const lockRoot = join(runtimeHome, "locks", "profile-migrations");
  await assertNoSymlinkedAncestors(lockRoot);
  await mkdir(lockRoot, { recursive: true });
  await assertNoSymlinkedAncestors(lockRoot);
  const lockPath = join(lockRoot, `${sha256(sourcePath)}.lock`);
  let handle;
  try {
    handle = await open(lockPath, "wx");
  } catch (error) {
    if (isAlreadyExists(error)) {
      throw new Error(`A migration is already in progress for ${sourcePath}.`);
    }
    throw error;
  }
  await handle.writeFile(`${process.pid}\n`);
  await handle.sync();
  await syncDirectory(lockRoot);
  return async () => {
    await handle.close();
    await rm(lockPath, { force: true });
    await syncDirectory(lockRoot);
  };
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isTrustedSystemAlias(path: string): boolean {
  return process.platform === "darwin" && (path === "/var" || path === "/tmp");
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "ENOENT");
}

function isAlreadyExists(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "EEXIST");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createTransactionId(target: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${timestamp}-${target}-${crypto.randomUUID().slice(0, 8)}`;
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}
