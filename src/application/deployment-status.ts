import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { parse as parseYAML } from "yaml";
import { BLOCK_END, BLOCK_START, resolveUserPath, type RuntimePaths, type TargetSpec } from "../../bin/runtime";
import { renderManagedMarkdown } from "../adapters/markdown-managed-block";
import { wrapAdoptedBlock } from "./adopt-existing";
import { assertMarkerFreePayload, inspectManagedRegionBytes } from "../domain/managed-regions";
import { parseProfileManifest } from "../domain/profile";
import { buildResourceGraph } from "../domain/resource-graph";
import { snapshotRegular } from "./profile-v1-transaction";

export type SyncState = "in-sync" | "drifted" | "missing" | "unmanaged" | "unknown";
export interface TargetStatus {
  name: string;
  agent: string | null;
  profile: string | null;
  mode: string | null;
  enabled: boolean | null;
  destination: string | null;
  syncState: SyncState;
  warnings: string[];
  nextAction: string;
}

type ReadSource = typeof snapshotRegular;
type Source = Awaited<ReturnType<ReadSource>> & { parentIdentity: string };

/** Observation only: no bootstrap, registration, preview or manager discovery. */
export async function observeDeploymentStatus(paths: RuntimePaths, read: ReadSource = snapshotRegular) {
  const targets: TargetStatus[] = [];
  const warnings: string[] = [];
  let entries: string[];
  try {
    const info = await lstat(paths.installedTargetsDir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Installed target directory is unsafe.");
    entries = (await readdir(paths.installedTargetsDir)).filter(name => name.endsWith(".yaml")).sort();
  } catch (error) {
    // Only proven absence is an empty install; access/type failures stay unknown.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(message(error));
    else {
      try { await parentIdentity(paths.installedTargetsDir); }
      catch (error) { warnings.push(message(error)); }
    }
    return { runtimeHome: paths.runtimeHome, scope: "gentlesmith-owned-region", targets, warnings };
  }

  for (const entry of entries) {
    const name = entry.slice(0, -5);
    const status: TargetStatus = {
      name, agent: null, profile: null, mode: null, enabled: null, destination: null,
      syncState: "unknown", warnings: [], nextAction: "Inspect the target definition and bound profile; status grants no write authority.",
    };
    targets.push(status);
    try {
      const sources: Source[] = [];
      const capture = async (path: string, allowMissing = false) => {
        const parent = await parentIdentity(path);
        const source = await read(path, allowMissing);
        if (parent !== await parentIdentity(path)) throw new Error("Source path changed during inspection.");
        sources.push({ ...source, parentIdentity: parent });
        return source;
      };
      const definition = await capture(join(paths.installedTargetsDir, entry));
      const spec = parseTarget(decode(definition.bytes));
      status.agent = spec.agent;
      status.profile = spec.profile;
      status.mode = spec.mode;
      status.enabled = spec.enabled !== false;
      status.destination = resolveUserPath(spec.destination);
      if (spec.mode !== "managed-block" && spec.mode !== "prepend") throw new Error(`Unsupported target mode ${spec.mode}; review-only.`);
      if (!spec.profile.endsWith(".yaml")) throw new Error("Bound profile is not a Profile v1 manifest; review-only.");

      const profilePath = resolveUserPath(spec.profile);
      const profileSource = await capture(profilePath);
      const profile = parseProfileManifest(decode(profileSource.bytes), profilePath);
      const declared = profile.targets ?? {};
      const renderTarget = name in declared ? name : spec.agent in declared ? spec.agent : Object.keys(declared).length === 0 ? name : null;
      if (renderTarget === null) throw new Error("Bound profile does not declare this target or agent.");
      if (declared[renderTarget] && declared[renderTarget]!.adapter !== "markdown-managed-block") throw new Error("Unsupported Profile v1 adapter; review-only.");
      const baseDir = dirname(profilePath);
      for (const artifact of profile.artifacts) {
        const path = resolve(baseDir, artifact.ref);
        if (isAbsolute(artifact.ref) || win32.isAbsolute(artifact.ref) || artifact.ref.split(/[\\/]+/).includes("..") || relative(baseDir, path).startsWith("..")) {
          throw new Error("Artifact reference escapes the profile directory.");
        }
        const source = await capture(path);
        decode(source.bytes); // Desired text must not be silently replacement-decoded.
      }
      const graph = await buildResourceGraph(profile, { baseDir });
      const rendered = renderManagedMarkdown({ graph, targetName: renderTarget }).content;
      const body = profile.adoption ? rendered : rendered.trim();
      assertMarkerFreePayload(body, `Target ${name}`);
      const desired = Buffer.from(profile.adoption ? wrapAdoptedBlock(body) : `${BLOCK_START}\n\n${body}\n\n${BLOCK_END}`);
      const destination = await capture(status.destination, true);
      let state: SyncState = "missing";
      if (destination.exists) {
        const inspection = inspectManagedRegionBytes(destination.bytes);
        const own = inspection.spans.filter(span => span.owner === "gentlesmith");
        if (inspection.classification === "malformed" || own.length > 1) throw new Error("Destination markers are malformed or duplicated.");
        if (own.length === 0) state = "unmanaged";
        else {
          const span = own[0]!;
          const observed = destination.bytes.subarray(span.range.utf8Start, span.range.utf8End);
          state = observed.equals(desired) ? "in-sync" : "drifted";
        }
      }
      // Re-read after rendering/inspection; bytes, inode, metadata and canonical
      // parent must still agree. This is a bounded observation, not a write lock.
      for (const before of sources) {
        const after = await read(before.path, !before.exists);
        if (!sameSource(before, after) || before.parentIdentity !== await parentIdentity(before.path)) {
          throw new Error("Source changed during status inspection; inspect again.");
        }
      }
      status.syncState = state;
      status.warnings.push(...graph.warnings);
      status.nextAction = state === "in-sync" ? "No own-region change observed; this does not prove agent behavior or write permission."
        : "Inspect the bound profile and live own region before considering a separate deployment preview.";
    } catch (error) { status.warnings.push(message(error)); }
  }
  return { runtimeHome: paths.runtimeHome, scope: "gentlesmith-owned-region", targets, warnings };
}

function parseTarget(raw: string): TargetSpec {
  const value = parseYAML(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Installed target must be a YAML mapping.");
  for (const key of ["agent", "profile", "destination", "mode"]) {
    if (typeof value[key] !== "string" || !value[key].trim()) throw new Error(`Installed target requires a ${key} string.`);
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error("Installed target enabled must be boolean.");
  return value as TargetSpec;
}

function decode(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function sameSource(before: Source, after: Awaited<ReturnType<ReadSource>>): boolean {
  return before.exists === after.exists && before.dev === after.dev && before.ino === after.ino
    && before.mode === after.mode && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs
    && before.bytes.equals(after.bytes);
}

/** Retain the nearest existing parent identity even for an absent destination.
 * Direct symlink/non-directory parents are not followed. Canonical identity also
 * catches retargeting of higher path components between bounded reads. */
async function parentIdentity(path: string): Promise<string> {
  let parent = dirname(path);
  while (true) {
    try {
      const info = await lstat(parent);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Source parent is unsafe.");
      return `${await realpath(parent)}:${info.dev}:${info.ino}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(parent) === parent) throw error;
      parent = dirname(parent);
    }
  }
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
