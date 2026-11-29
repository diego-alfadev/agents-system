import { lstat, readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import {
  listInstalledTargets, listTargetTemplates, resolveUserPath,
  type NamedTarget, type RuntimePaths, type TargetSpec,
} from "../../bin/runtime";
import { parseGentleAiState, type GentleAiVersionObservation } from "../adapters/local-manager-ownership-evidence";
import { inspectManagedRegionBytes } from "../domain/managed-regions";
import { AdoptionRefusal, checkAdoptionTarget, describeUnmanagedSegments, planAdoptionSpan, planLegacyRegionAdoption } from "./adopt-existing";
import { observeDeploymentStatus, type TargetStatus } from "./deployment-status";

export const GUIDE_CHECK_SCHEMA = "gentlesmith.guide-check/v1";
export type GuideCase =
  | "empty" | "hand-written" | "gentle-ai-only" | "legacy-gentlesmith"
  | "managed-in-sync" | "managed-drifted" | "refused";
export interface GuideNext { command: string | null; writes: string }
/** `later` names work the next command deliberately leaves for a separate step. */
export interface GuideCheckEntry { target: string; path: string | null; case: GuideCase; reason: string; next: GuideNext; later?: string }
export interface GuideCheckReport { schema: typeof GUIDE_CHECK_SCHEMA; targets: GuideCheckEntry[] }

export interface GuideCheckDependencies {
  home: string;
  observeGentleAi: () => Promise<GentleAiVersionObservation>;
  supportedGentleAiVersions: readonly string[];
}

/** A registered target whose bound Profile v1 manifest renders its Gentlesmith region is managed, not
 * earlier output: guide routes it to status or the edit-preview route, and adopt refuses it. */
export function managedSyncState(status: TargetStatus | undefined): "in-sync" | "drifted" | undefined {
  return status?.syncState === "in-sync" || status?.syncState === "drifted" ? status.syncState : undefined;
}

const DEFAULT_TEMPLATES = ["claude", "codex", "opencode", "opencode-agents"];
const NOTHING: GuideNext = { command: null, writes: "nothing" };
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Read-only: classifies each target's destination and names the existing command to run next. */
export async function checkGuideTargets(
  paths: RuntimePaths, options: { target?: string }, deps: GuideCheckDependencies,
): Promise<GuideCheckReport> {
  const installed = await listInstalledTargets(paths);
  const templates = await listTargetTemplates(paths);
  const candidates: Array<{ target: NamedTarget; installed: boolean } | { missing: string }> = [];
  if (options.target) {
    const own = installed.find(target => target.name === options.target);
    const template = templates.find(target => target.name === options.target);
    candidates.push(own ? { target: own, installed: true } : template ? { target: template, installed: false } : { missing: options.target });
  } else if (installed.length > 0) {
    candidates.push(...installed.map(target => ({ target, installed: true })));
  } else {
    candidates.push(...templates.filter(target => DEFAULT_TEMPLATES.includes(target.name)).map(target => ({ target, installed: false })));
  }

  let gentleAi: Promise<string | undefined> | undefined;
  let status: Promise<TargetStatus[]> | undefined;
  const context: Context = {
    paths,
    gentleAiRefusal: () => gentleAi ??= gentleAiRefusal(deps),
    status: async name => (await (status ??= observeDeploymentStatus(paths).then(report => report.targets))).find(item => item.name === name),
  };
  const targets: GuideCheckEntry[] = [];
  for (const candidate of candidates) {
    if ("missing" in candidate) {
      targets.push({ target: candidate.missing, path: null, case: "refused",
        reason: `No installed target or built-in template is named ${candidate.missing}. List them with gentlesmith target list.`, next: NOTHING });
      continue;
    }
    try { targets.push(await checkTarget(candidate.target, candidate.installed, context)); }
    catch (error) {
      targets.push({ target: candidate.target.name, path: safeDestination(candidate.target.spec), case: "refused",
        reason: `The target could not be inspected: ${error instanceof Error ? error.message : String(error)}`, next: NOTHING });
    }
  }
  return { schema: GUIDE_CHECK_SCHEMA, targets };
}

interface Context {
  paths: RuntimePaths;
  gentleAiRefusal(): Promise<string | undefined>;
  status(name: string): Promise<TargetStatus | undefined>;
}

async function checkTarget(target: NamedTarget, installed: boolean, context: Context): Promise<GuideCheckEntry> {
  const { name, spec } = target;
  const path = resolveUserPath(spec.destination);
  const entry = (kind: GuideCase, reason: string, next: GuideNext = NOTHING): GuideCheckEntry => ({ target: name, path, case: kind, reason, next });

  let registrationCommand: string | undefined;
  if (installed) {
    const check = await checkAdoptionTarget(context.paths, name);
    if (!check.ok && check.code === "disabled") {
      return entry("refused", check.message, { command: `gentlesmith target enable ${quote(name)}`,
        writes: `Sets enabled: true in ${target.path}; ${path} is not changed.` });
    }
    if (!check.ok && check.code === "unsupported-mode") return entry("refused", check.message);
    if (!check.ok && check.code === "not-installed") return entry("refused", check.message);
    if (!check.ok && check.code === "registration-invalid") {
      return entry("refused", check.message, { command: check.registrationCommand ?? null,
        writes: `Re-registers the current target definition through a saved preview under ${context.paths.runtimeHome} and its displayed --apply step; if the existing record cannot be read, the command reports why and changes nothing. ${path} is not changed.` });
    }
    if (!check.ok) registrationCommand = check.registrationCommand;
  } else if (spec.mode !== "managed-block" && spec.mode !== "prepend") {
    return entry("refused", `Target mode ${spec.mode} is not supported by adopt or Profile v1 deployment; only managed-block and prepend targets are.`);
  }

  const bytes = await readDestination(path);
  if (typeof bytes === "string") return entry("refused", bytes);
  let content: "empty" | "hand-written" | "gentle-ai-only" | "gentlesmith";
  let adoptedBytes = 0;
  try {
    adoptedBytes = planAdoptionSpan(bytes ?? Buffer.alloc(0)).adopted.length;
    content = "hand-written";
  } catch (error) {
    if (!(error instanceof AdoptionRefusal)) throw error;
    if (error.code === "empty") content = "empty";
    else if (error.code === "nothing-unmanaged") content = "gentle-ai-only";
    else if (error.code === "gentlesmith-region-present") content = "gentlesmith";
    else return entry("refused", error.message);
  }

  if (content === "gentlesmith") {
    const status = installed && registrationCommand === undefined ? await context.status(name) : undefined;
    const managed = managedSyncState(status);
    if (managed === "in-sync") {
      return entry("managed-in-sync", "The Gentlesmith region matches the bound Profile v1 manifest.",
        { command: "gentlesmith status", writes: "nothing" });
    }
    if (managed !== "drifted") return legacyEntry({ name, path, installed, source: bytes!, registrationCommand }, context);
  }

  const gentleAi = await context.gentleAiRefusal();
  if (gentleAi) return entry("refused", gentleAi);
  const kind: GuideCase = content === "gentlesmith" ? "managed-drifted" : content;
  const foreign = bytes ? inspectManagedRegionBytes(bytes).topLevelSpans.length : 0;
  const reasons: Record<Exclude<typeof kind, "legacy-gentlesmith" | "managed-in-sync" | "refused">, string> = {
    empty: bytes === undefined ? "The destination file does not exist yet; nothing needs preserving." : "The destination file is empty; nothing needs preserving.",
    "hand-written": `Hand-written instructions (${adoptedBytes} bytes) with no Gentlesmith region${foreign > 0 ? `, followed by ${foreign} gentle-ai region(s) that stay untouched` : ""}. Adopt wraps those exact bytes in place, so the agent reads the same text.`,
    "gentle-ai-only": `Only gentle-ai managed regions (${foreign}); a new Gentlesmith profile is added alongside them and they stay untouched.`,
    "managed-drifted": "The Gentlesmith region differs from the bound Profile v1 manifest. The preview shows the exact change before anything is applied.",
  };
  const reason = reasons[kind as keyof typeof reasons];

  if (!installed) {
    return entry(kind, `${reason} The target is not installed yet.`, { command: `gentlesmith target add ${quote(name)}`,
      writes: `Creates the target definition ${join(context.paths.installedTargetsDir, `${name}.yaml`)} and its registration record; ${path} is not changed.` });
  }
  if (registrationCommand) {
    return entry(kind, `${reason} The target definition must be registered first.`, { command: registrationCommand,
      writes: `Saves a registration preview under ${context.paths.runtimeHome}; its displayed --apply step records the registration. ${path} is not changed.` });
  }
  const preview = (profile: string): GuideNext => ({
    command: `gentlesmith v1 preview --profile ${quote(resolveUserPath(profile))} --target ${quote(name)}`,
    writes: `Saves a v1 preview record under ${context.paths.runtimeHome}; ${path} is not changed until you run the returned v1 apply.`,
  });
  if (kind === "hand-written") {
    return entry(kind, reason, { command: `gentlesmith adopt --target ${quote(name)}`,
      writes: `Writes a draft profile under ${join(context.paths.runtimeHome, "drafts")} and a v1 preview record; ${path} is not changed until you run the returned v1 apply.` });
  }
  if (kind === "managed-drifted" || spec.profile.endsWith(".yaml")) return entry(kind, reason, preview(spec.profile));
  return entry(kind, `${reason} No Profile v1 manifest is bound yet; create one, then preview it for this target.`, { command: "gentlesmith forge",
    writes: `Writes a new profile draft under ${join(context.paths.runtimeHome, "forges")}; ${path} is not changed.` });
}

/** Earlier Gentlesmith output: register the target first, then adopt its region in place. */
async function legacyEntry(input: { name: string; path: string; installed: boolean; source: Buffer; registrationCommand?: string },
  context: Context): Promise<GuideCheckEntry> {
  const { name, path, installed } = input;
  const entry = (kind: GuideCase, reason: string, next: GuideNext = NOTHING): GuideCheckEntry => ({ target: name, path, case: kind, reason, next });
  let legacy;
  try { legacy = planLegacyRegionAdoption(input.source); }
  catch (error) {
    if (error instanceof AdoptionRefusal) return entry("refused", error.message);
    throw error;
  }
  const refusal = await context.gentleAiRefusal();
  if (refusal) return entry("refused", refusal);
  const reason = `Earlier Gentlesmith output (${legacy.interior.length} bytes inside its region${legacy.foreignRegions > 0 ? `, followed by ${legacy.foreignRegions} gentle-ai region(s) that stay untouched` : ""}) that no registered Profile v1 binding manages. Adopt reads only that region's interior and keeps every byte outside it.`;
  const later = legacy.unmanaged.length > 0 ? { later: describeUnmanagedSegments(legacy.unmanaged).join(" ") } : {};
  const legacyCase = (next: GuideNext, why = reason): GuideCheckEntry => ({ ...entry("legacy-gentlesmith", why, next), ...later });
  if (!installed) {
    return legacyCase({ command: `gentlesmith target add --from-existing ${quote(name)}`,
      writes: `Creates the target definition ${join(context.paths.installedTargetsDir, `${name}.yaml`)} and its registration record; ${path} is not changed.` },
      `${reason} The target is not installed yet.`);
  }
  if (input.registrationCommand) {
    return legacyCase({ command: input.registrationCommand,
      writes: `Saves a registration preview under ${context.paths.runtimeHome}; its displayed --apply step records the registration. ${path} is not changed.` },
      `${reason} The target definition must be registered first.`);
  }
  return legacyCase({ command: `gentlesmith adopt --target ${quote(name)}`,
    writes: `Writes a draft profile from the region's interior under ${join(context.paths.runtimeHome, "drafts")}, an audit receipt under ${join(context.paths.runtimeHome, "audit", "ownership-overrides")} and a v1 preview record; ${path} is not changed until you run the returned v1 apply.` });
}

/** Returns the bytes, undefined when absent, or a refusal reason. Profile v1 preview and
 * apply require a regular, unlinked file and never write through a symlink, so a
 * symlinked destination is refused here too rather than classified by its target.
 * Any other failure to inspect the destination is a refusal for this target only. */
async function readDestination(path: string): Promise<Buffer | undefined | string> {
  try {
    let info;
    try { info = await lstat(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (info.isSymbolicLink()) {
      const link = resolvePath(dirname(path), await readlink(path));
      let target;
      try { target = await stat(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return `The destination is a symbolic link to ${link}, which does not exist.`;
        throw error;
      }
      if (!target.isFile()) return `The destination is a symbolic link to ${link}, which is not a regular file.`;
      return `The destination is a symbolic link to ${await realpath(path)}. Gentlesmith writes only regular files and will not write through or replace a link; to manage it, replace the link with the file it points to (or point the target at that file) and check again.`;
    }
    if (!info.isFile()) return "The destination exists but is not a regular file.";
    return await readFile(path);
  } catch (error) {
    return inspectionRefusal(path, error);
  }
}

function inspectionRefusal(path: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  const head = `The destination ${path} cannot be inspected (${code ?? "unknown error"})`;
  if (code === "ELOOP") return `${head}: it is a symbolic link loop that never reaches a file. Replace the link with a regular file and check again.`;
  if (code === "EACCES" || code === "EPERM") return `${head}: permission denied on the file or one of its parent directories. Restore read access and check again.`;
  if (code === "ENOTDIR") return `${head}: a parent component of the path is not a directory. Fix the path or the target destination and check again.`;
  return `${head}: ${error instanceof Error ? error.message : String(error)}`;
}

/** Mirrors the ownership evidence rule: an installed gentle-ai that is not a verified supported
 * release, or whose state cannot be read, makes every write to its carriers block. */
async function gentleAiRefusal(deps: GuideCheckDependencies): Promise<string | undefined> {
  const version = await deps.observeGentleAi();
  if (version.status === "absent") return undefined;
  const supported = deps.supportedGentleAiVersions.join(", ");
  if (version.status === "present-unverified") {
    return `gentle-ai${version.version ? ` ${version.version}` : ""} is installed but its version could not be verified (supported: ${supported}); ownership checks block writes until a verified supported release is installed.`;
  }
  if (!deps.supportedGentleAiVersions.includes(version.version)) {
    return `gentle-ai ${version.version} is not a supported version (supported: ${supported}); ownership checks block writes until a supported release is installed.`;
  }
  const statePath = join(deps.home, ".gentle-ai", "state.json");
  const subject = `gentle-ai ${version.version} state (${statePath})`;
  let state: string;
  try { state = await readFile(statePath, "utf8"); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return `${subject} is missing. ${STATE_CONSEQUENCE} ${STATE_REMEDY}`;
    return `${subject} cannot be read (${code ?? "unknown error"}); restore read access to it. ${STATE_CONSEQUENCE}`;
  }
  if (parseGentleAiState(state) === undefined) {
    return `${subject} is corrupt: it is not valid JSON or lacks the installed agent list and a known persona. ${STATE_CONSEQUENCE} ${STATE_REMEDY}`;
  }
  return undefined;
}

// gentle-ai records installed_agents and persona only on a real install or sync; its
// --dry-run modes leave them unset. Neither is run from here: both rewrite agent files.
const STATE_CONSEQUENCE = "Without it Gentlesmith cannot tell which agent files and regions gentle-ai owns, so every write to a file gentle-ai may manage is refused.";
const STATE_REMEDY = "Run gentle-ai sync (preview it first with gentle-ai sync --dry-run) to rewrite the state for your installed agents; if the state still lacks them, rerun gentle-ai install for those agents. Then check again.";

function safeDestination(spec: TargetSpec): string | null {
  try { return resolveUserPath(spec.destination); } catch { return null; }
}
