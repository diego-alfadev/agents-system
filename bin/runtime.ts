#!/usr/bin/env bun

import { Buffer } from "node:buffer";
import {
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYAML, stringify as stringifyYAML } from "yaml";
import { createTargetDefinition } from "../src/application/target-registration";
import { inspectManagedRegions, spliceGentlesmithBytes } from "../src/domain/managed-regions";

export const PACKAGE_ROOT = resolve(import.meta.dir, "..");
export const BLOCK_NAME = "gentlesmith";
export const BLOCK_START = `<!-- gentle-ai-overlay:${BLOCK_NAME} -->`;
export const BLOCK_END = `<!-- /gentle-ai-overlay:${BLOCK_NAME} -->`;
export const BLOCK_RE = new RegExp(
  [
    `<!-- gentle-ai-overlay:${BLOCK_NAME} -->[\\s\\S]*?<!-- /gentle-ai-overlay:${BLOCK_NAME} -->`,
    `<!-- agents-system:start [^>]*-->[\\s\\S]*?<!-- agents-system:end -->`,
  ].join("|"),
  "m",
);
export const FRAGMENT_MARKER_PREFIX = `<!-- gentle-ai-overlay:${BLOCK_NAME} fragment=`;

export interface ProfileSpec {
  name: string;
  description?: string;
  kind?: "developer" | "domain" | "blank" | "subagent";
  include: string[];
  skills?: string[];
}

export interface TargetSpec {
  agent: string;
  profile: string;
  destination: string;
  mode: "managed-block" | "prepend" | "per-fragment" | "opencode-agent";
  enabled?: boolean;
  sourceTemplate?: string;
}

export interface RuntimePaths {
  packageRoot: string;
  runtimeHome: string;
  builtInFragmentsDir: string;
  builtInProfilesDir: string;
  builtInPresetsDir: string;
  builtInTargetTemplatesDir: string;
  localFragmentsDir: string;
  localProfilesDir: string;
  localPresetsDir: string;
  installedTargetsDir: string;
  engineProfileFile: string;
  stateFile: string;
  renderedDir: string;
  discoveryDir: string;
}

export interface RuntimeState {
  initialized?: boolean;
  initializedAt?: string;
  lastDiscovery?: {
    recommendations?: {
      fragments?: string[];
      targets?: string[];
      skills?: string[];
      warnings?: string[];
    };
  };
}

export interface NamedTarget {
  name: string;
  spec: TargetSpec;
  path: string;
}

function defaultRuntimeHome(): string {
  return join(homedir(), ".gentlesmith");
}

export function resolveUserPath(p: string): string {
  const home = process.env.HOME ?? homedir();
  const cwd = process.cwd();
  const replacements: Array<[string, string]> = [
    ["${HOME}", home],
    ["$HOME", home],
    ["~", home],
    ["${CWD}", cwd],
    ["$CWD", cwd],
  ];
  let expanded = p;
  for (const [token, replacement] of replacements) {
    if (expanded === token || expanded.startsWith(`${token}/`) || expanded.startsWith(`${token}\\`)) {
      expanded = `${replacement}${expanded.slice(token.length)}`;
      break;
    }
  }
  return resolve(cwd, expanded);
}

export function resolveRuntimePaths(): RuntimePaths {
  const runtimeHome = resolveUserPath(process.env.GENTLESMITH_HOME || defaultRuntimeHome());

  return {
    packageRoot: PACKAGE_ROOT,
    runtimeHome,
    builtInFragmentsDir: join(PACKAGE_ROOT, "fragments"),
    builtInProfilesDir: join(PACKAGE_ROOT, "profiles"),
    builtInPresetsDir: join(PACKAGE_ROOT, "presets"),
    builtInTargetTemplatesDir: join(PACKAGE_ROOT, "targets"),
    localFragmentsDir: join(runtimeHome, "fragments-local"),
    localProfilesDir: join(runtimeHome, "profiles"),
    localPresetsDir: join(runtimeHome, "presets"),
    installedTargetsDir: join(runtimeHome, "targets"),
    engineProfileFile: join(runtimeHome, "engine.yaml"),
    stateFile: join(runtimeHome, "state.yaml"),
    renderedDir: join(runtimeHome, ".last-rendered"),
    discoveryDir: join(runtimeHome, "discovery"),
  };
}

export async function ensureRuntimeDirs(paths: RuntimePaths): Promise<void> {
  await mkdir(paths.runtimeHome, { recursive: true });
  await mkdir(paths.localFragmentsDir, { recursive: true });
  await mkdir(paths.localProfilesDir, { recursive: true });
  await mkdir(paths.localPresetsDir, { recursive: true });
  await mkdir(paths.installedTargetsDir, { recursive: true });
  await mkdir(paths.renderedDir, { recursive: true });
  await mkdir(paths.discoveryDir, { recursive: true });
}

export async function loadYAML<T>(path: string): Promise<T> {
  return parseYAML(await readFile(path, "utf8")) as T;
}

export async function writeYAML(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stringifyYAML(value), "utf8");
}

export async function loadRuntimeState(paths: RuntimePaths): Promise<RuntimeState> {
  if (!existsSync(paths.stateFile)) return {};
  return loadYAML<RuntimeState>(paths.stateFile);
}

export async function saveRuntimeState(paths: RuntimePaths, state: RuntimeState): Promise<void> {
  await writeYAML(paths.stateFile, state);
}

export async function markRuntimeInitialized(
  paths: RuntimePaths,
  statePatch: Partial<RuntimeState> = {},
): Promise<RuntimeState> {
  const current = await loadRuntimeState(paths);
  const next: RuntimeState = {
    ...current,
    ...statePatch,
    initialized: true,
    initializedAt: current.initializedAt ?? new Date().toISOString(),
  };
  await saveRuntimeState(paths, next);
  return next;
}

export async function isRuntimeInitialized(paths: RuntimePaths): Promise<boolean> {
  const state = await loadRuntimeState(paths);
  return state.initialized === true;
}

export async function listBuiltInProfiles(paths: RuntimePaths): Promise<Array<{ name: string; path: string }>> {
  const files = (await readdir(paths.builtInProfilesDir)).filter((f) => f.endsWith(".yaml") && !f.startsWith("local-"));
  return files.map((f) => ({ name: f.replace(/\.yaml$/, ""), path: join(paths.builtInProfilesDir, f) }));
}

export async function listLocalProfiles(paths: RuntimePaths): Promise<Array<{ name: string; path: string }>> {
  if (!existsSync(paths.localProfilesDir)) return [];
  const files = (await readdir(paths.localProfilesDir)).filter((f) => f.endsWith(".yaml"));
  return files.map((f) => ({ name: f.replace(/\.yaml$/, ""), path: join(paths.localProfilesDir, f) }));
}

export async function loadProfile(paths: RuntimePaths, name: string): Promise<ProfileSpec> {
  const localPath = join(paths.localProfilesDir, `${name}.yaml`);
  if (existsSync(localPath)) return loadYAML<ProfileSpec>(localPath);
  return loadYAML<ProfileSpec>(join(paths.builtInProfilesDir, `${name}.yaml`));
}

export function resolveFragmentPath(paths: RuntimePaths, ref: string): string {
  const localPath = join(paths.localFragmentsDir, `${ref}.md`);
  if (existsSync(localPath)) return localPath;
  return join(paths.builtInFragmentsDir, `${ref}.md`);
}

export function resolvePresetPath(paths: RuntimePaths, name: string): string | null {
  const localPath = join(paths.localPresetsDir, `${name}.yaml`);
  if (existsSync(localPath)) return localPath;
  const builtInPath = join(paths.builtInPresetsDir, `${name}.yaml`);
  if (existsSync(builtInPath)) return builtInPath;
  return null;
}

export async function listTargetTemplates(paths: RuntimePaths): Promise<NamedTarget[]> {
  const files = (await readdir(paths.builtInTargetTemplatesDir)).filter((f) => f.endsWith(".yaml"));
  const out: NamedTarget[] = [];
  for (const file of files.sort()) {
    const name = file.replace(/\.yaml$/, "");
    const path = join(paths.builtInTargetTemplatesDir, file);
    out.push({ name, spec: await loadYAML<TargetSpec>(path), path });
  }
  return out;
}

export async function listInstalledTargets(paths: RuntimePaths): Promise<NamedTarget[]> {
  if (!existsSync(paths.installedTargetsDir)) return [];
  const files = (await readdir(paths.installedTargetsDir)).filter((f) => f.endsWith(".yaml"));
  const out: NamedTarget[] = [];
  for (const file of files.sort()) {
    const name = file.replace(/\.yaml$/, "");
    const path = join(paths.installedTargetsDir, file);
    out.push({ name, spec: await loadYAML<TargetSpec>(path), path });
  }
  return out;
}

export async function loadInstalledTarget(paths: RuntimePaths, name: string): Promise<NamedTarget | null> {
  const path = join(paths.installedTargetsDir, `${name}.yaml`);
  if (!existsSync(path)) return null;
  return { name, spec: await loadYAML<TargetSpec>(path), path };
}

/** Render a review-only action bound to the same runtime root. */
export function targetRegistrationReviewCommand(paths: RuntimePaths, name: string): string {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  return `GENTLESMITH_HOME=${quote(paths.runtimeHome)} gentlesmith target adopt ${quote(name)}`;
}

/** Only explicit new-resource creation registers prospective binding authority. */
export async function createInstalledTarget(paths: RuntimePaths, name: string, spec: TargetSpec): Promise<void> {
  try {
    await createTargetDefinition(paths.runtimeHome, name, Buffer.from(stringifyYAML(spec), "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error([
      message,
      "Target creation did not finish successfully. If the definition exists, review it before recovery.",
      "It will not be deleted or adopted automatically.",
      `Review registration: ${targetRegistrationReviewCommand(paths, name)}`,
    ].join("\n"), { cause: error });
  }
}

export async function saveInstalledTarget(paths: RuntimePaths, name: string, spec: TargetSpec): Promise<void> {
  await writeYAML(join(paths.installedTargetsDir, `${name}.yaml`), spec);
}

export async function removeInstalledTarget(paths: RuntimePaths, name: string): Promise<void> {
  const path = join(paths.installedTargetsDir, `${name}.yaml`);
  if (existsSync(path)) {
    await Bun.file(path).delete();
  }
}

// Detection is read-only, so an unrelated malformed foreign marker must not hide an
// intact Gentlesmith pair; splicing still refuses malformed documents.
export function hasManagedBlock(content: string): boolean {
  return inspectManagedRegions(content).spans.some(({ owner }) => owner === "gentlesmith");
}

export function stripManagedBlock(content: string): string {
  const source = Buffer.from(content, "utf8");
  const result = spliceGentlesmithBytes(
    source,
    inspectManagedRegions(content),
    new Uint8Array(),
    "append",
  );
  return Buffer.from(result.bytes).toString("utf8");
}

async function readInstalledTargetMarkers(spec: TargetSpec): Promise<boolean> {
  const destination = resolveUserPath(spec.destination);
  try {
    if (spec.mode === "per-fragment") {
      const entries = (await readdir(destination)).filter((f) => f.endsWith(".mdc"));
      for (const file of entries) {
        const raw = await readFile(join(destination, file), "utf8");
        if (raw.includes(FRAGMENT_MARKER_PREFIX)) return true;
      }
      return false;
    }
    return hasManagedBlock(await readFile(destination, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export interface TargetDetectionFailure {
  template: NamedTarget;
  path: string;
  code: string;
  message: string;
}

/** Only a missing destination means "no output here"; any other read failure is reported for that
 * template, so an unreadable file is never mistaken for one that holds no Gentlesmith output. */
export async function detectExistingTargetTemplates(paths: RuntimePaths): Promise<{ detected: NamedTarget[]; failures: TargetDetectionFailure[] }> {
  const templates = await listTargetTemplates(paths);
  const detected: NamedTarget[] = [];
  const failures: TargetDetectionFailure[] = [];

  for (const template of templates) {
    if (template.name === "agents-project") continue;
    try {
      if (await readInstalledTargetMarkers(template.spec)) detected.push(template);
    } catch (error) {
      failures.push({ template, path: resolveUserPath(template.spec.destination),
        code: (error as NodeJS.ErrnoException).code ?? "unknown error", message: error instanceof Error ? error.message : String(error) });
    }
  }

  return { detected, failures };
}

export async function ensureRuntimeState(paths: RuntimePaths): Promise<void> {
  await ensureRuntimeDirs(paths);
}

export async function findNewestLocalProfile(paths: RuntimePaths): Promise<string | null> {
  if (!existsSync(paths.localProfilesDir)) return null;
  const files = (await readdir(paths.localProfilesDir)).filter((f) => f.startsWith("local-") && f.endsWith(".yaml"));
  if (files.length === 0) return null;

  const withMtime = await Promise.all(
    files.map(async (file) => ({
      path: join(paths.localProfilesDir, file),
      mtime: (await stat(join(paths.localProfilesDir, file))).mtimeMs,
    })),
  );
  withMtime.sort((a, b) => b.mtime - a.mtime);
  return withMtime[0].path;
}

export async function writeRuntimeFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

export async function cloneTemplateTarget(paths: RuntimePaths, templateName: string): Promise<TargetSpec> {
  const templatePath = join(paths.builtInTargetTemplatesDir, `${templateName}.yaml`);
  const spec = await loadYAML<TargetSpec>(templatePath);
  return {
    ...spec,
    enabled: spec.enabled ?? true,
    sourceTemplate: templateName,
  };
}

export async function listInstalledTargetNames(paths: RuntimePaths): Promise<string[]> {
  return (await listInstalledTargets(paths)).map((target) => target.name);
}

export async function removePathIfExists(path: string): Promise<void> {
  if (!existsSync(path)) return;
  await Bun.file(path).delete();
}
