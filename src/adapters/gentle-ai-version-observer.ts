import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, readFile, readlink } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import type { OwnershipSourceSnapshot } from "../domain/ownership";
import type { GentleAiVersionObservation } from "./local-manager-ownership-evidence";
export interface GentleAiVersionObserverIo {
  lstat(path: string): Promise<Stats>; readFile(path: string): Promise<Buffer>;
  readlink(path: string): Promise<Buffer>; access(path: string, mode: number): Promise<void>;
}
export interface GentleAiVersionObserverOptions {
  path?: string; cwd?: string; maxSymlinkHops?: number;
  io?: Partial<GentleAiVersionObserverIo>;
}
interface ObservedSource {
  kind: "file" | "link"; executable: boolean;
  source: OwnershipSourceSnapshot; token: string;
}
type StableNode =
  | { kind: "file"; bytes: Buffer; executable: boolean; observed: ObservedSource }
  | { kind: "link"; target?: string; observed: ObservedSource }
  | { kind: "other" | "missing" | "invalid" };
type Resolution =
  | { kind: "missing" }
  | { kind: "unverified"; observed: ObservedSource[] }
  | { kind: "file"; path: string; file: Extract<StableNode, { kind: "file" }>; observed: ObservedSource[] };
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const DEFAULT_IO: GentleAiVersionObserverIo = {
  lstat,
  readFile: (path) => readFile(path),
  readlink: (path) => readlink(path, { encoding: "buffer" }),
  access,
};
export function createGentleAiVersionObserver(options: GentleAiVersionObserverOptions = {})
  : () => Promise<GentleAiVersionObservation> {
  return async () => {
    const io = { ...DEFAULT_IO, ...options.io };
    const cwd = options.cwd ?? process.cwd();
    for (const entry of (options.path ?? process.env.PATH ?? "").split(delimiter)) {
      const result = await resolveCandidate(resolve(cwd, entry || ".", "gentle-ai"),
        options.maxSymlinkHops ?? 32, io);
      if (result.kind === "missing") continue;
      if (result.kind === "unverified") return unverified(undefined, result.observed);
      const layout = homebrewLayout(result.path);
      if (!layout || !result.file.executable) return unverified(layout?.version, result.observed);
      const receiptNode = await stableNode(layout.receipt, false, io);
      if (receiptNode.kind === "link") {
        return unverified(layout.version, [...result.observed, receiptNode.observed]);
      }
      if (receiptNode.kind !== "file") return unverified(layout.version, result.observed);
      const observed = unique([...result.observed, receiptNode.observed]);
      if (!validReceipt(receiptNode.bytes, layout.version) || !await recheck(observed, io)) {
        return unverified(layout.version, observed);
      }
      return {
        status: "verified", version: layout.version, sources: snapshots(observed),
        provenance: { status: "verified", version: layout.version, evidence: "homebrew-install-receipt" },
      };
    }
    return { status: "absent" };
  };
}
async function resolveCandidate(candidate: string, maxHops: number, io: GentleAiVersionObserverIo)
  : Promise<Resolution> {
  const observed: ObservedSource[] = [];
  const seen = new Set<string>();
  let physical = candidate;
  let finalWasPresent = false;
  let hops = 0;
  while (true) {
    const root = parse(physical).root;
    const parts = physical.slice(root.length).split(sep).filter(Boolean);
    let cursor = root;
    let followed = false;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!;
      const final = index === parts.length - 1;
      // ".." must follow the walked physical directory, not a lexically collapsed path.
      if (part === "." || part === "..") {
        if (final) return { kind: "unverified", observed };
        if (part === "..") cursor = dirname(cursor);
        continue;
      }
      cursor = join(cursor, part);
      let before: Stats;
      try {
        before = await io.lstat(cursor);
      } catch (error) {
        if (isMissing(error) && !finalWasPresent) return { kind: "missing" };
        return { kind: "unverified", observed };
      }
      if (before.isSymbolicLink()) {
        const link = await stableLink(cursor, before, io);
        if (link.kind !== "link") return { kind: "unverified", observed };
        observed.push(link.observed);
        if (final) finalWasPresent = true;
        const identity = `${link.observed.source.identityKey}:${parts.slice(index + 1).join(sep)}`;
        if (!link.target || seen.has(identity) || hops++ >= maxHops) {
          return { kind: "unverified", observed };
        }
        seen.add(identity);
        const target = isAbsolute(link.target) ? link.target : `${dirname(cursor)}${sep}${link.target}`;
        physical = [target, ...parts.slice(index + 1)].join(sep);
        followed = true;
        break;
      }
      if (!final) {
        if (!before.isDirectory()) return finalWasPresent
          ? { kind: "unverified", observed } : { kind: "missing" };
        continue;
      }
      finalWasPresent = true;
      if (!before.isFile()) return { kind: "unverified", observed };
      const file = await stableFile(cursor, before, true, io);
      if (file.kind !== "file") return { kind: "unverified", observed };
      observed.push(file.observed);
      return { kind: "file", path: cursor, file, observed: unique(observed) };
    }
    if (!followed) return { kind: "unverified", observed };
  }
}
async function stableNode(
  path: string,
  executable: boolean,
  io: GentleAiVersionObserverIo,
): Promise<StableNode> {
  try {
    const before = await io.lstat(path);
    return before.isSymbolicLink()
      ? stableLink(path, before, io) : stableFile(path, before, executable, io);
  } catch (error) {
    return { kind: isMissing(error) ? "missing" : "invalid" };
  }
}
async function stableLink(
  path: string,
  before: Stats,
  io: GentleAiVersionObserverIo,
): Promise<StableNode> {
  try {
    if (!before.isSymbolicLink()) return { kind: "other" };
    const raw = await io.readlink(path);
    const after = await io.lstat(path);
    if (!after.isSymbolicLink() || !same(before, after)) return { kind: "invalid" };
    const observed = observation("link", path, raw, after, false);
    const target = raw.toString("utf8");
    return { kind: "link", observed,
      ...(Buffer.from(target, "utf8").equals(raw) && !target.includes("\0") ? { target } : {}) };
  } catch {
    return { kind: "invalid" };
  }
}
async function stableFile(
  path: string,
  before: Stats,
  requireExecutable: boolean,
  io: GentleAiVersionObserverIo,
): Promise<StableNode> {
  try {
    if (!before.isFile()) return { kind: "other" };
    const bytes = await io.readFile(path);
    let executable = !requireExecutable;
    if (requireExecutable) {
      try { await io.access(path, constants.X_OK); executable = true; } catch { /* denied */ }
    }
    const after = await io.lstat(path);
    if (!after.isFile() || !same(before, after)) return { kind: "invalid" };
    return { kind: "file", bytes, executable,
      observed: observation("file", path, bytes, after, requireExecutable) };
  } catch {
    return { kind: "invalid" };
  }
}
async function recheck(
  observed: readonly ObservedSource[],
  io: GentleAiVersionObserverIo,
): Promise<boolean> {
  for (const previous of observed) {
    const current = await stableNode(previous.source.path, previous.executable, io);
    if (current.kind !== previous.kind || current.observed.token !== previous.token
      || (previous.executable && current.kind === "file" && !current.executable)) return false;
  }
  return true;
}
function observation(
  kind: "file" | "link", path: string, bytes: Buffer, stat: Stats, executable: boolean,
): ObservedSource {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const identityKey = `inode:${stat.dev}:${stat.ino}`;
  const metadata = [stat.dev, stat.ino, stat.nlink, stat.uid, stat.gid, stat.mode,
    stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
  return { kind, executable, source: { path, sha256, identityKey },
    token: `${kind}:${metadata}:${sha256}` };
}
function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.uid === b.uid
    && a.gid === b.gid && a.mode === b.mode && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function homebrewLayout(path: string): { version: string; receipt: string } | undefined {
  const binDir = dirname(path), versionDir = dirname(binDir), formulaDir = dirname(versionDir);
  const version = basename(versionDir);
  if (basename(path) !== "gentle-ai" || basename(binDir) !== "bin"
    || basename(formulaDir) !== "gentle-ai" || basename(dirname(formulaDir)) !== "Cellar"
    || !SEMVER.test(version) || !isAbsolute(path)) return undefined;
  return { version, receipt: join(versionDir, "INSTALL_RECEIPT.json") };
}
function validReceipt(bytes: Buffer, version: string): boolean {
  try {
    const source = (JSON.parse(bytes.toString("utf8")) as {
      source?: { tap?: unknown; spec?: unknown; versions?: { stable?: unknown } };
    }).source;
    return source?.tap === "gentleman-programming/tap" && source.spec === "stable"
      && source.versions?.stable === version;
  } catch { return false; }
}
function unverified(
  version: string | undefined,
  observed: readonly ObservedSource[],
): GentleAiVersionObservation {
  return { status: "present-unverified", ...(version ? { version } : {}), sources: snapshots(observed) };
}
function unique(items: readonly ObservedSource[]): ObservedSource[] {
  return [...new Map(items.map((item) => [`${item.source.path}\0${item.token}`, item])).values()];
}
function snapshots(items: readonly ObservedSource[]): OwnershipSourceSnapshot[] {
  return unique(items).map(({ source }) => source);
}
function isMissing(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}
