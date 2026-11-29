import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** A destination that is a symbolic link: `target` is the link text, `resolved` the regular file it names. */
export interface DestinationLink { path: string; target: string; resolved: string }
export type DestinationLinkBinding = Pick<DestinationLink, "path" | "target">;
export type DestinationLinkRefusalCode = "dangling" | "not-regular" | "hard-linked" | "outside-home" | "loop";

export class DestinationLinkRefusal extends Error {
  constructor(readonly code: DestinationLinkRefusalCode, message: string) { super(message); this.name = "DestinationLinkRefusal"; }
}

const MAX_HOPS = 32;
const defaultHome = () => process.env.HOME ?? homedir();

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Undefined when `path` is absent or not a symbolic link. Otherwise follows the chain once,
 * hop by hop, and returns it only when every hop stays inside the home directory and it ends at
 * a regular, singly linked file; anything else is a refusal naming why. */
export async function resolveDestinationLink(path: string, home = defaultHome()): Promise<DestinationLink | undefined> {
  try { if (!(await lstat(path)).isSymbolicLink()) return undefined; }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  const target = await readlink(path);
  const realHome = await realpath(home).catch(() => resolve(home));
  const head = `The destination ${path} is a symbolic link`;
  let current = path;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const next = resolve(await realpath(dirname(current)), await readlink(current));
    if (!within(realHome, next)) {
      throw new DestinationLinkRefusal("outside-home", `${head} that leads to ${next}, outside your home directory ${realHome}. Gentlesmith only writes linked files inside your home; point the link (or the target) at a file there and check again.`);
    }
    let info;
    try { info = await lstat(next); }
    catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw new DestinationLinkRefusal("dangling", `${head} to ${next}, which does not exist. Create that file or fix the link, then check again.`);
      }
      throw error;
    }
    if (info.isSymbolicLink()) { current = next; continue; }
    if (!info.isFile()) throw new DestinationLinkRefusal("not-regular", `${head} to ${next}, which is not a regular file.`);
    if (info.nlink !== 1) {
      throw new DestinationLinkRefusal("hard-linked", `${head} to ${next}, which has ${info.nlink} hard links; an in-place write would change every one of them, so Gentlesmith only writes a singly linked file.`);
    }
    const resolved = await realpath(next);
    if (!within(realHome, resolved)) {
      throw new DestinationLinkRefusal("outside-home", `${head} that leads to ${resolved}, outside your home directory ${realHome}. Gentlesmith only writes linked files inside your home; point the link (or the target) at a file there and check again.`);
    }
    return { path, target, resolved };
  }
  await realpath(path); // a true loop fails here with the system's own ELOOP
  throw new DestinationLinkRefusal("loop", `${head} chain longer than ${MAX_HOPS} hops (a loop or near-loop) that never reaches a file.`);
}

/** Refuses unless `binding.path` is still the same link text naming the same resolved file. */
export async function assertDestinationLinkUnchanged(binding: DestinationLinkBinding, resolved: string, home = defaultHome()): Promise<void> {
  let current: DestinationLink | undefined;
  try { current = await resolveDestinationLink(binding.path, home); }
  catch (error) {
    throw new Error(`Profile v1 refused: destination link ${binding.path} no longer resolves to ${resolved}. ${error instanceof Error ? error.message : String(error)} Preview again.`);
  }
  if (!current || current.target !== binding.target || current.resolved !== resolved) {
    const now = current ? `now points to ${current.target} (${current.resolved})` : "is no longer a symbolic link";
    throw new Error(`Profile v1 refused: destination link ${binding.path} ${now}; the preview bound it to ${binding.target} (${resolved}). Nothing was written; preview again.`);
  }
}

export function isDestinationLinkBinding(value: unknown): value is DestinationLinkBinding {
  return typeof value === "object" && value !== null && Object.keys(value).sort().join() === "path,target"
    && typeof (value as DestinationLinkBinding).path === "string" && isAbsolute((value as DestinationLinkBinding).path)
    && typeof (value as DestinationLinkBinding).target === "string" && (value as DestinationLinkBinding).target.length > 0;
}
