import { lstat, readFile } from "node:fs/promises";
import type { Stats } from "node:fs";

export type Snapshot = { path: string; exists: boolean; bytes: Buffer; mode: number; dev: number; ino: number; mtimeMs: number; ctimeMs: number };

export async function snapshotRegular(path: string, allowMissing = false): Promise<Snapshot> {
  let before: Stats;
  try { before = await lstat(path); }
  catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { path, exists: false, bytes: Buffer.alloc(0), mode: 0, dev: 0, ino: 0, mtimeMs: 0, ctimeMs: 0 };
    }
    throw error;
  }
  if (!before.isFile() || before.nlink !== 1) throw new Error(`Profile v1 transaction requires a regular singly linked file${before.isSymbolicLink() ? " (final-symlink)" : ""}: ${path}`);
  const bytes = await readFile(path);
  const after = await lstat(path);
  if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    throw new Error(`Profile v1 source drifted while reading: ${path}`);
  }
  return { path, exists: true, bytes, mode: before.mode & 0o777, dev: before.dev, ino: before.ino, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs };
}
