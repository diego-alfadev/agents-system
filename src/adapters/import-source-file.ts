import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";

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
  // A dotfiles symlink is read at the file it resolves to; a retargeted link changes the identity.
  const physical = await realpath(path);
  const before = await lstat(physical);
  const bytes = await readFile(physical);
  const after = await lstat(physical);
  const changed = before.dev !== after.dev || before.ino !== after.ino
    || before.size !== after.size || before.mtimeMs !== after.mtimeMs;
  if (changed) throw new Error(`Import source changed while reading: ${path}`);
  return {
    content: bytes.toString("utf8"),
    snapshot: {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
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
