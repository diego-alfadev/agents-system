import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";

export interface ImportSourceSnapshot {
  path: string;
  sha256: string;
  identityKey: string;
  size: number;
  mtimeMs: number;
}

export async function readStableImportSource(
  path: string,
): Promise<{ content: string; snapshot: ImportSourceSnapshot }> {
  const before = await lstat(path);
  if (before.isSymbolicLink()) throw new Error(`Refusing symlinked import source: ${path}`);
  const content = await readFile(path, "utf8");
  const after = await lstat(path);
  const changed = before.dev !== after.dev || before.ino !== after.ino
    || before.size !== after.size || before.mtimeMs !== after.mtimeMs;
  if (changed) throw new Error(`Import source changed while reading: ${path}`);
  return {
    content,
    snapshot: {
      path,
      sha256: createHash("sha256").update(content).digest("hex"),
      identityKey: `inode:${after.dev}:${after.ino}`,
      size: after.size,
      mtimeMs: after.mtimeMs,
    },
  };
}

export async function verifyImportSourceSnapshot(expected: ImportSourceSnapshot): Promise<void> {
  const { snapshot } = await readStableImportSource(expected.path);
  if (snapshot.sha256 !== expected.sha256 || snapshot.identityKey !== expected.identityKey) {
    throw new Error(`Import source changed after planning: ${expected.path}`);
  }
}
