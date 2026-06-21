#!/usr/bin/env bun
/**
 * gentlesmith browse — interactive TUI for exploring and managing profiles
 */

import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { checkbox, confirm, input, select, Separator } from "@inquirer/prompts";
import type { ExitPromptError as ExitPromptErrorType } from "@inquirer/core";
import { parse as parseYAML, stringify as stringifyYAML } from "yaml";
import {
  PACKAGE_ROOT,
  ensureRuntimeState,
  listBuiltInProfiles,
  listInstalledTargets,
  listLocalProfiles,
  resolveFragmentPath as resolveRuntimeFragmentPath,
  resolveRuntimePaths,
} from "./runtime";
import { discoverRuntime, summarizeDiscovery } from "./discovery";
import { scanAgentSetup, type SourceCandidate } from "../src/application/scan-setup";
import { loadEngineProfile } from "../src/adapters/file-engine-profile-store";
import { engineProfileSummary, evaluateAssistedTaskRisk } from "../src/application/engine-profile";
import { createCliGenerationEngine } from "../src/adapters/cli-generation-engine";
import { probeGenerationEngine } from "../src/application/generation-engine";
import {
  AlignmentProposalError,
  createAlignmentProposal,
} from "../src/application/alignment-proposal";
import {
  applyProfileMigration,
  rollbackProfileMigration,
} from "../src/application/profile-migration";
import {
  listMigrationDrafts,
  listMigrationTransactions,
  preferLocalProfileOverrides,
  rankAlignmentProfiles,
  suggestAlignmentProfileName,
} from "../src/application/profile-migration-cockpit";
import { configureEngineProfile } from "./engine";

const PATHS = resolveRuntimePaths();

const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  magenta: (s: string) => `\x1b[35m${s}\x1b[0m`,
  underline: (s: string) => `\x1b[4m${s}\x1b[0m`,
};

const HEADER = `${c.bold("gentlesmith")} ${c.dim("browse")}`;
const LINE = c.dim("─".repeat(60));

interface FragmentInfo {
  ref: string;
  heading: string;
  source: "repo" | "local";
  category: string;
  path: string;
}

interface ProfileInfo {
  name: string;
  file: string;
  description: string;
  include: string[];
  skills: string[];
  isLocal: boolean;
}

interface TargetInfo {
  name: string;
  agent: string;
  profile: string;
  destination: string;
  mode: string;
  enabled: boolean;
}

interface BundleInfo {
  kind: "forge" | "patch";
  name: string;
  path: string;
  mtime: number;
}

function clear() {
  process.stdout.write("\x1b[2J\x1b[H");
}

function banner(section?: string) {
  clear();
  const title = section ? `${HEADER}  ${c.dim("›")}  ${c.cyan(section)}` : HEADER;
  console.log(`\n  ${title}\n  ${LINE}\n`);
}

async function pause() {
  await input({ message: c.dim("press enter to continue") });
}

function openPathInEditor(path: string, kind: "file" | "folder"): void {
  const code = spawnSync("which", ["code"], { stdio: "pipe" });
  if (code.status === 0) {
    spawnSync("code", [path], { stdio: "inherit" });
    return;
  }

  if (kind === "file") {
    const editor = process.env.EDITOR || process.env.VISUAL || "vi";
    spawnSync(editor, [path], { stdio: "inherit" });
    return;
  }

  if (process.platform === "darwin") {
    spawnSync("open", [path], { stdio: "inherit" });
    return;
  }

  console.log(`\n  No folder opener found. Open manually: ${path}\n`);
}

function openPathsInCode(paths: string[]): boolean {
  const code = spawnSync("which", ["code"], { stdio: "pipe" });
  if (code.status !== 0) return false;
  return reportChildResult(spawnSync("code", paths, { stdio: "inherit" }), `code ${paths.join(" ")}`);
}

function runGentlesmith(args: string[]): boolean {
  const result = spawnSync("bun", [join(PACKAGE_ROOT, "bin/distribute.ts"), ...args], { stdio: "inherit" });
  return reportChildResult(result, `gentlesmith ${args.join(" ")}`);
}

function reportChildResult(result: SpawnSyncReturns<Buffer>, label: string): boolean {
  if (result.error) {
    console.error(`\n  ${c.red("✗")} ${label} failed: ${result.error.message}\n`);
    return false;
  }
  if (result.status !== 0) {
    console.error(`\n  ${c.red("✗")} ${label} exited with status ${result.status ?? "unknown"}\n`);
    return false;
  }
  return true;
}

async function discoverFragments(): Promise<FragmentInfo[]> {
  const repoFragments = new Map<string, string>();
  const localFragments = new Map<string, string>();

  async function collectRefs(dir: string, prefix: string, map: Map<string, string>) {
    if (!existsSync(dir)) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith("_")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await collectRefs(full, prefix ? `${prefix}/${entry.name}` : entry.name, map);
      } else if (entry.name.endsWith(".md")) {
        const ref = prefix ? `${prefix}/${entry.name.replace(/\.md$/, "")}` : entry.name.replace(/\.md$/, "");
        map.set(ref, full);
      }
    }
  }

  await collectRefs(PATHS.builtInFragmentsDir, "", repoFragments);
  await collectRefs(PATHS.localFragmentsDir, "", localFragments);

  const refs = new Set([...repoFragments.keys(), ...localFragments.keys()]);
  const out: FragmentInfo[] = [];
  for (const ref of [...refs].sort()) {
    const localPath = localFragments.get(ref);
    const fullPath = localPath ?? repoFragments.get(ref)!;
    out.push({
      ref,
      heading: await extractHeading(fullPath),
      source: localPath ? "local" : "repo",
      category: ref.includes("/") ? ref.split("/")[0] : "other",
      path: fullPath,
    });
  }
  return out;
}

async function extractHeading(path: string): Promise<string> {
  const raw = await readFile(path, "utf8");
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const match = /^#\s+(.+)/m.exec(body);
  return match ? match[1].trim() : "(no heading)";
}

async function extractSummary(path: string): Promise<{ heading: string; lines: number; firstParagraph: string }> {
  const raw = await readFile(path, "utf8");
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
  const heading = /^#\s+(.+)/m.exec(body)?.[1]?.trim() ?? "(no heading)";
  const lines = body.split("\n").length;
  const paragraphs = body.split(/\n\n+/).filter((p) => !p.startsWith("#") && p.trim().length > 0);
  let firstParagraph = paragraphs[0]?.trim() ?? "";
  if (firstParagraph.length > 120) firstParagraph = `${firstParagraph.slice(0, 117)}...`;
  return { heading, lines, firstParagraph };
}

async function loadProfiles(): Promise<ProfileInfo[]> {
  const out: ProfileInfo[] = [];

  for (const profile of await listBuiltInProfiles(PATHS)) {
    const raw = parseYAML(await readFile(profile.path, "utf8")) as Record<string, unknown>;
    out.push({
      name: (raw.name as string) ?? profile.name,
      file: profile.path,
      description: (raw.description as string) ?? "",
      include: Array.isArray(raw.include) ? raw.include as string[] : [],
      skills: Array.isArray(raw.skills) ? raw.skills as string[] : [],
      isLocal: false,
    });
  }

  for (const profile of await listLocalProfiles(PATHS)) {
    const raw = parseYAML(await readFile(profile.path, "utf8")) as Record<string, unknown>;
    out.push({
      name: (raw.name as string) ?? profile.name,
      file: profile.path,
      description: (raw.description as string) ?? "",
      include: Array.isArray(raw.include) ? raw.include as string[] : [],
      skills: Array.isArray(raw.skills) ? raw.skills as string[] : [],
      isLocal: true,
    });
  }

  return out;
}

async function loadTargets(): Promise<TargetInfo[]> {
  const installed = await listInstalledTargets(PATHS);
  return installed.map((target) => ({
    name: target.name,
    agent: target.spec.agent,
    profile: target.spec.profile,
    destination: target.spec.destination,
    mode: target.spec.mode,
    enabled: target.spec.enabled !== false,
  }));
}

function resolveFragmentPath(ref: string): string {
  return resolveRuntimeFragmentPath(PATHS, ref);
}

async function showFragments() {
  banner("Fragments");
  const fragments = await discoverFragments();
  const maxRef = Math.max(...fragments.map((f) => f.ref.length), 10);

  let lastCategory = "";
  for (const fragment of fragments) {
    if (fragment.category !== lastCategory) {
      if (lastCategory) console.log("");
      console.log(`  ${c.bold(fragment.category.toUpperCase())}`);
      lastCategory = fragment.category;
    }
    const tag = fragment.source === "local" ? c.yellow(" (local)") : "";
    console.log(`    ${c.cyan(fragment.ref.padEnd(maxRef + 2))} ${fragment.heading}${tag}`);
  }

  console.log(`\n  ${c.dim(`${fragments.length} fragments total`)}\n`);

  const action = await select({
    message: "Next?",
    choices: [
      { name: "Inspect a fragment", value: "inspect" },
      { name: "Open a fragment in editor", value: "open" },
      { name: "Back to menu", value: "back" },
    ],
  });

  if (action === "inspect") await inspectFragment(fragments);
  if (action === "open") await openFragment(fragments);
}

async function inspectFragment(fragments?: FragmentInfo[]) {
  const allFragments = fragments ?? await discoverFragments();
  banner("Inspect Fragment");

  const ref = await select({
    message: "Which fragment?",
    choices: allFragments.map((fragment) => ({
      name: `${fragment.ref}  ${c.dim("—")}  ${fragment.heading}${fragment.source === "local" ? c.yellow(" (local)") : ""}`,
      value: fragment.ref,
    })),
  });

  const fragment = allFragments.find((entry) => entry.ref === ref)!;
  const raw = await readFile(fragment.path, "utf8");
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
  const profiles = await loadProfiles();
  const usedBy = profiles.filter((profile) => profile.include.includes(ref));

  banner(`Fragment: ${ref}`);
  console.log(`  ${c.bold(fragment.heading)}`);
  console.log(`  ${c.dim(`source: ${fragment.source}  |  ${body.split("\n").length} lines  |  ${fragment.path}`)}`);
  if (usedBy.length > 0) console.log(`  ${c.dim("used by:")} ${usedBy.map((profile) => c.cyan(profile.name)).join(", ")}`);
  console.log(`\n  ${LINE}\n`);

  for (const line of body.split("\n").slice(0, 25)) {
    console.log(`  ${c.dim("│")} ${line}`);
  }
  if (body.split("\n").length > 25) {
    console.log(`  ${c.dim(`│ ... (${body.split("\n").length - 25} more lines)`)}`);
  }

  console.log("");
  await pause();
}

async function showProfiles() {
  banner("Profiles");
  const profiles = await loadProfiles();
  for (const profile of profiles) {
    const tag = profile.isLocal ? c.yellow(" (local)") : c.dim(" (bundled)");
    console.log(`  ${c.bold(profile.name)}${tag}  ${c.dim(`— ${profile.include.length} fragments`)}`);
  }

  console.log("");
  const action = await select({
    message: "Next?",
    choices: [
      { name: "Inspect a profile", value: "detail" },
      { name: "Open profile workspace", value: "open-profile" },
      { name: "Open profiles folder", value: "open-folder" },
      { name: "Back to menu", value: "back" },
    ],
  });

  if (action === "detail") await profileDetail();
  if (action === "open-profile") await openProfile();
  if (action === "open-folder") await openProfilesFolder();
}

async function profileDetail(preselected?: string) {
  const profiles = await loadProfiles();
  const profileName = preselected ?? await select({
    message: "Which profile?",
    choices: profiles.map((profile) => ({
      name: `${profile.name}  ${c.dim(`(${profile.include.length} fragments)`)}`,
      value: profile.name,
    })),
  });

  const profile = profiles.find((entry) => entry.name === profileName);
  if (!profile) return;

  banner(`Profile: ${profile.name}`);
  console.log(`  ${c.bold(profile.name)}  ${profile.isLocal ? c.yellow("(local)") : c.dim("(bundled)")}`);
  if (profile.description) console.log(`  ${c.dim(profile.description)}`);
  console.log("");

  const targets = await loadTargets();
  const usedByTargets = targets.filter((target) => target.profile === profile.name);
  if (usedByTargets.length > 0) {
    console.log(`  ${c.underline("Rendered to:")}`);
    for (const target of usedByTargets) {
      const status = target.enabled ? c.green("enabled") : c.yellow("disabled");
      console.log(`    ${c.cyan(target.name)}  →  ${target.destination}  ${c.dim(`(${target.mode})`)}  ${status}`);
    }
    console.log("");
  }

  console.log(`  ${c.underline("Fragments included:")}\n`);
  if (profile.include.length === 0) {
    console.log(`    ${c.dim("(empty profile)")}\n`);
  } else {
    let lastCategory = "";
    for (const ref of profile.include) {
      const category = ref.includes("/") ? ref.split("/")[0] : "other";
      if (category !== lastCategory) {
        if (lastCategory) console.log("");
        console.log(`    ${c.bold(category.toUpperCase())}`);
        lastCategory = category;
      }

      const fragmentPath = resolveFragmentPath(ref);
      if (!existsSync(fragmentPath)) {
        console.log(`      ${c.red("✗")} ${ref}  ${c.red("— missing!")}`);
        continue;
      }
      const summary = await extractSummary(fragmentPath);
      const isLocal = existsSync(join(PATHS.localFragmentsDir, `${ref}.md`));
      console.log(`      ${c.green("●")} ${c.cyan(ref)}${isLocal ? c.yellow(" ◂local") : ""}  ${c.dim(`(${summary.lines} lines)`)}`);
      if (summary.firstParagraph) console.log(`        ${c.dim(summary.firstParagraph)}`);
    }
  }

  if (profile.skills.length > 0) {
    console.log(`\n  ${c.underline("Skills declared:")}\n`);
    for (const skill of profile.skills) {
      console.log(`    ${c.magenta("◆")} ${skill}`);
    }
  }

  console.log("");
  const action = await select({
    message: "Next?",
    choices: [
      ...(profile.isLocal ? [{ name: "Open profile workspace", value: "open" }] : []),
      { name: "Back", value: "back" },
    ],
  });
  if (action === "open" && profile.isLocal) await openProfile(profile.file);
}

async function showTargets() {
  banner("Targets");
  const targets = await loadTargets();
  for (const target of targets) {
    const modeColor = target.mode === "per-fragment" ? c.magenta(target.mode) : c.green(target.mode);
    console.log(`  ${c.bold(target.name)}  ${target.enabled ? c.green("enabled") : c.yellow("disabled")}`);
    console.log(`    agent:    ${target.agent}`);
    console.log(`    profile:  ${target.profile}`);
    console.log(`    dest:     ${c.cyan(target.destination)}`);
    console.log(`    mode:     ${modeColor}`);
    console.log("");
  }

  console.log(`  ${c.dim(`${targets.length} targets installed`)}\n`);
  await pause();
}

async function showDiscovery() {
  banner("Discovery");
  const snapshot = await discoverRuntime(PATHS);
  for (const line of summarizeDiscovery(snapshot)) console.log(`  - ${line}`);
  console.log("");
  await pause();
}

async function showAssistantSettings() {
  banner("AI Help");
  const profile = await loadEngineProfile(PATHS.engineProfileFile);
  if (profile) {
    console.log(`  ${c.green("●")} ${engineProfileSummary(profile)}`);
    console.log(`  ${c.dim(`${profile.engine} · ${profile.model}`)}`);
  } else {
    console.log(`  ${c.dim("Gentlesmith will ask before the first task that needs AI help.")}`);
    console.log(`  ${c.dim("Scanning, browsing, editing, previewing, and exporting still work offline.")}`);
  }
  console.log("");
  const action = await select({
    message: "AI help settings:",
    choices: [
      { name: profile ? "Change quality, agent, or model" : "Set up AI help", value: "configure" },
      ...(profile ? [{ name: "Disable saved AI help", value: "clear" }] : []),
      { name: "Back", value: "back" },
    ],
  });
  if (action === "configure") runGentlesmith(["engine", "configure"]);
  if (action === "clear") runGentlesmith(["engine", "clear"]);
}

async function showSkills() {
  banner("Skills");
  const snapshot = await discoverRuntime(PATHS);
  if (snapshot.skills.length === 0) {
    console.log("  No installed skills detected in known roots.");
    console.log("  Use gentle-ai or another skill builder/installer, then re-run discovery.\n");
    await pause();
    return;
  }

  let lastSource = "";
  for (const skill of snapshot.skills) {
    if (skill.source !== lastSource) {
      if (lastSource) console.log("");
      console.log(`  ${c.bold(skill.source.toUpperCase())}`);
      lastSource = skill.source;
    }
    console.log(`    ${c.magenta("◆")} ${skill.name}  ${c.dim(skill.path)}`);
  }
  console.log("");
  await pause();
}

async function editProfile() {
  banner("Edit Profile");
  const profiles = await loadProfiles();
  const localProfiles = profiles.filter((profile) => profile.isLocal);

  if (localProfiles.length === 0) {
    console.log(`  ${c.yellow("No local profiles found.")} Run ${c.cyan("gentlesmith init")} first.\n`);
    await pause();
    return;
  }

  const profilePath = await select({
    message: "Which profile to edit?",
    choices: localProfiles.map((profile) => ({
      name: `${profile.name}  ${c.dim(`(${profile.include.length} fragments)`)}`,
      value: profile.file,
    })),
  });

  const profileDoc = parseYAML(await readFile(profilePath, "utf8")) as Record<string, unknown>;
  const currentIncludes = Array.isArray(profileDoc.include) ? profileDoc.include as string[] : [];
  const fragments = await discoverFragments();
  const categories = [...new Set(fragments.map((fragment) => fragment.category))];
  const choices: Array<{ name: string; value: string; checked: boolean } | Separator> = [];

  for (const category of categories) {
    choices.push(new Separator(c.dim(`── ${category} ──`)));
    for (const fragment of fragments.filter((entry) => entry.category === category)) {
      choices.push({
        name: `${fragment.ref}  ${c.dim("—")}  ${fragment.heading}${fragment.source === "local" ? c.yellow(" ◂local") : ""}`,
        value: fragment.ref,
        checked: currentIncludes.includes(fragment.ref),
      });
    }
  }

  banner("Edit Profile");
  console.log(`  Editing ${c.bold(profilePath.replace(`${PATHS.runtimeHome}/`, "~/.gentlesmith/"))}\n`);
  console.log(`  ${c.dim("Space = toggle, Enter = confirm, Ctrl-C = cancel")}\n`);

  const selected = await checkbox({ message: "Fragments:", choices });
  const added = selected.filter((item) => !currentIncludes.includes(item));
  const removed = currentIncludes.filter((item) => !selected.includes(item));

  if (added.length === 0 && removed.length === 0) {
    console.log(`\n  ${c.dim("No changes.")}\n`);
    await pause();
    return;
  }

  banner("Edit Profile — Review Changes");
  for (const ref of added) console.log(`  ${c.green("+ " + ref)}`);
  for (const ref of removed) console.log(`  ${c.red("- " + ref)}`);
  console.log("");

  const ok = await confirm({ message: "Save these changes?", default: true });
  if (!ok) return;

  profileDoc.include = selected;
  await writeFile(profilePath, stringifyYAML(profileDoc), "utf8");
  console.log(`\n  ${c.green("✓")} Saved. Run ${c.cyan("gentlesmith sync --apply")} to render.\n`);
  await pause();
}

async function createProfile() {
  banner("Create Profile");
  const rawHandle = await input({
    message: "Profile name:",
    validate: (value) => value.trim().length > 0 || "Cannot be empty",
  });

  const slug = rawHandle.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const fileName = `local-${slug}.yaml`;
  const filePath = join(PATHS.localProfilesDir, fileName);

  if (existsSync(filePath)) {
    console.log(`\n  ${c.yellow(fileName)} already exists. Use ${c.cyan("Edit")} instead.\n`);
    await pause();
    return;
  }

  const fragments = await discoverFragments();
  const categories = [...new Set(fragments.map((fragment) => fragment.category))];
  const choices: Array<{ name: string; value: string; checked: boolean } | Separator> = [];
  for (const category of categories) {
    choices.push(new Separator(c.dim(`── ${category} ──`)));
    for (const fragment of fragments.filter((entry) => entry.category === category)) {
      choices.push({
        name: `${fragment.ref}  ${c.dim("—")}  ${fragment.heading}`,
        value: fragment.ref,
        checked: false,
      });
    }
  }

  const selected = await checkbox({ message: "Include:", choices });
  const profile = {
    name: `local-${slug}`,
    description: "Created via gentlesmith browse",
    include: selected,
  };

  await writeFile(filePath, stringifyYAML(profile), "utf8");
  console.log(`\n  ${c.green("✓")} Created ${c.cyan(fileName)} with ${selected.length} fragments.`);
  console.log(`  Run ${c.cyan("gentlesmith sync --apply")} to render.\n`);
  await pause();
}

async function openProfile(selectedPath?: string) {
  banner("Open Profile Workspace");
  const profiles = (await loadProfiles()).filter((profile) => profile.isLocal);
  if (profiles.length === 0) {
    console.log(`  ${c.yellow("No local profiles found.")}\n`);
    await pause();
    return;
  }

  const profilePath = selectedPath ?? await select({
      message: "Which profile workspace to open?",
      choices: profiles.map((profile) => ({
        name: `${profile.name}  ${c.dim(`(${profile.include.length} fragments)`)}`,
        value: profile.file,
      })),
    });

  const workspacePath = await writeProfileWorkspace(profilePath);
  const profile = parseYAML(await readFile(profilePath, "utf8")) as Record<string, unknown>;
  const includes = Array.isArray(profile.include) ? profile.include.filter((x): x is string => typeof x === "string") : [];
  const fragmentPaths = includes
    .map((ref) => resolveFragmentPath(ref))
    .filter((path) => existsSync(path));

  if (!openPathsInCode([workspacePath, profilePath, ...fragmentPaths])) {
    console.log(`\n  VS Code CLI not found. Opening profile file instead.\n`);
    openPathInEditor(profilePath, "file");
  }
}

async function writeProfileWorkspace(profilePath: string): Promise<string> {
  const profileName = basename(profilePath).replace(/\.yaml$/, "");
  const workspaceDir = join(PATHS.runtimeHome, "workspaces");
  const workspacePath = join(workspaceDir, `${profileName}.code-workspace`);
  await mkdir(workspaceDir, { recursive: true });
  const snapshot = await discoverRuntime(PATHS);
  const skillRoots = Array.from(new Set(snapshot.skills.map((skill) => skill.root))).filter((root) => existsSync(root));

  const workspace = {
    folders: [
      { name: "profile", path: PATHS.localProfilesDir },
      { name: "local fragments", path: PATHS.localFragmentsDir },
      { name: "built-in fragments", path: PATHS.builtInFragmentsDir },
      ...skillRoots.map((root) => ({ name: `skills: ${root.split("/").slice(-2).join("/")}`, path: root })),
    ],
    settings: {
      "files.exclude": {
        "**/.DS_Store": true,
      },
    },
  };

  await writeFile(workspacePath, JSON.stringify(workspace, null, 2) + "\n", "utf8");
  return workspacePath;
}

async function openProfilesFolder() {
  banner("Open Profiles Folder");
  openPathInEditor(PATHS.localProfilesDir, "folder");
}

async function openFragment(fragments?: FragmentInfo[]) {
  const allFragments = fragments ?? await discoverFragments();
  const ref = await select({
    message: "Which fragment to open?",
    choices: allFragments.map((fragment) => ({
      name: `${fragment.ref}  ${c.dim("—")}  ${fragment.heading}${fragment.source === "local" ? c.yellow(" (local)") : ""}`,
      value: fragment.ref,
    })),
  });
  const fragment = allFragments.find((entry) => entry.ref === ref)!;
  console.log(`\n  Opening ${c.cyan(ref)}...\n`);
  openPathInEditor(fragment.path, "file");
}

function isSafeFragmentCategory(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/.test(value);
}

async function scaffoldFragment() {
  banner("New Fragment");
  const category = await select({
    message: "Category:",
    choices: [
      { name: "persona", value: "persona" },
      { name: "rules", value: "rules" },
      { name: "env", value: "env" },
      { name: "other (type your own)", value: "_custom" },
    ],
  });

  const actualCategory = category === "_custom"
    ? (await input({
      message: "Category name:",
      validate: (value) => isSafeFragmentCategory(value.trim()) || "Use safe path segments like `references` or `rules/project`",
    })).trim().toLowerCase()
    : category;
  const name = (await input({
    message: "Fragment name (kebab-case):",
    validate: (value) => /^[a-z0-9][a-z0-9-]*$/.test(value.trim()) || "Use kebab-case (e.g. my-rule)",
  })).trim();
  const heading = (await input({
    message: "Heading (shown in browse):",
    default: name.replace(/-/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()),
  })).trim();

  const filePath = join(PATHS.localFragmentsDir, `${actualCategory}/${name}.md`);
  if (existsSync(filePath)) {
    console.log(`\n  ${c.yellow("Already exists:")} ${filePath}\n`);
    await pause();
    return;
  }

  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `# ${heading}\n\n`, "utf8");
  console.log(`\n  ${c.green("✓")} Created ${c.cyan(`${actualCategory}/${name}`)} at ${c.dim(filePath)}`);
  const openNow = await confirm({ message: "Open in editor?", default: true });
  if (openNow) openPathInEditor(filePath, "file");
  await pause();
}

async function dryRun() {
  banner("Dry-run");
  runGentlesmith(["sync"]);
  console.log("");
  await pause();
}

async function applyNow() {
  banner("Apply Current Bindings");
  const ok = await confirm({ message: "Write current target bindings to agent config files?", default: true });
  if (!ok) return;
  if (runGentlesmith(["sync", "--apply"])) console.log(`\n  ${c.green("✓")} Done.\n`);
  await pause();
}

async function applyProfile() {
  banner("Apply / Switch Profile");
  const profiles = await loadProfiles();
  if (profiles.length === 0) {
    console.log("  No profiles found. Run forge first.\n");
    await pause();
    return;
  }

  const profileName = await select({
    message: "Profile to apply:",
    choices: profiles.map((profile) => ({
      name: `${profile.name}${profile.isLocal ? c.yellow(" (local)") : c.dim(" (bundled)")}  ${c.dim(`${profile.include.length} fragments`)}`,
      value: profile.name,
    })),
  });

  banner(`Apply: ${profileName}`);
  console.log(`  Previewing switch to ${c.cyan(profileName)}...\n`);
  const previewOk = runGentlesmith(["apply", profileName]);
  if (!previewOk) {
    await pause();
    return;
  }

  const ok = await confirm({ message: `Apply ${profileName} now?`, default: false });
  if (!ok) {
    console.log(`\n  ${c.dim("No changes written.")}\n`);
    await pause();
    return;
  }

  if (runGentlesmith(["apply", profileName, "--apply"])) {
    console.log(`\n  ${c.green("✓")} Applied ${c.cyan(profileName)}.\n`);
  }
  await pause();
}

async function alignAgentSetup() {
  while (true) {
    banner("Align Agent Setup");
    const drafts = await listMigrationDrafts(process.cwd());
    const transactions = await listMigrationTransactions(PATHS.runtimeHome);

    const action = await select({
      message: "What do you want to do?",
      choices: [
        { name: `${c.green("Create")} a new alignment proposal`, value: "create" },
        ...(drafts.length > 0
          ? [{ name: `${c.green("Review")} and align one agent`, value: "migrate" }]
          : []),
        ...(transactions.length > 0
          ? [{ name: `${c.yellow("Undo")} a recent alignment`, value: "rollback" }]
          : []),
        { name: "Back", value: "back" },
      ],
    });
    if (action === "back") return;
    if (action === "create") await createAlignmentProposalFromBrowse();
    if (action === "migrate") await migrateAgentFromDraft(drafts);
    if (action === "rollback") await rollbackAgentMigration(transactions);
  }
}

async function createAlignmentProposalFromBrowse() {
  banner("New Alignment Proposal");
  const profiles = await loadProfiles();
  if (profiles.length === 0) {
    console.log("  No profile exists to use as the desired source of truth.\n");
    console.log(`  ${c.dim("Create or import a profile first.")}\n`);
    await pause();
    return;
  }

  const targets = await loadTargets();
  const availableProfiles = preferLocalProfileOverrides(profiles);
  const rankedProfiles = rankAlignmentProfiles(
    availableProfiles,
    targets.filter((target) => target.enabled).map((target) => target.profile),
  );
  const profileName = await select({
    message: "Profile that should become the source of truth:",
    choices: rankedProfiles.map((profile, index) => ({
      name: `${profile.name}${profile.isLocal ? c.yellow(" (personal)") : c.dim(" (built-in)")}` +
        (index === 0 ? c.green("  recommended") : ""),
      value: profile.name,
    })),
  });
  const selectedProfile = availableProfiles.find((profile) => profile.name === profileName)!;
  const draftName = (await input({
    message: "Name for the reviewed profile:",
    default: suggestAlignmentProfileName(selectedProfile),
    validate: (value) =>
      /^[a-z0-9][a-z0-9._-]*$/i.test(value.trim()) ||
      "Use a short portable name without spaces.",
  })).trim();
  const believedCurrentState = (await input({
    message: "What do you believe is active today?",
    default: "My agents share a similar setup, but some instructions may differ or have been overwritten.",
    validate: (value) => value.trim().length > 0 || "This answer prevents speculative work.",
  })).trim();
  const desiredState = (await input({
    message: "What outcome do you want?",
    default: selectedProfile.description ||
      `Use ${draftName} consistently while preserving agent-specific capabilities.`,
    validate: (value) => value.trim().length > 0 || "Describe the desired outcome.",
  })).trim();
  const boundary = (await input({
    message: "What must be preserved or avoided?",
    default: "Preserve agent-specific tools and capabilities. Do not modify live files without confirmation.",
  })).trim();

  let assistant = await loadEngineProfile(PATHS.engineProfileFile);
  if (!assistant) {
    banner("Set Up AI Help");
    console.log(`  ${c.dim("A local agent will analyze the evidence and produce a proposal only.")}\n`);
    try {
      assistant = await configureEngineProfile();
    } catch (error) {
      showSafeOperationError("AI help could not be configured.", error);
      await pause();
      return;
    }
  }
  let engine = createCliGenerationEngine(assistant.engine);
  if (!engine.available()) {
    banner("Refresh AI Help");
    console.log(`  ${c.yellow("!")} The saved ${assistant.engine} agent is no longer available.`);
    console.log(`  ${c.dim("Choose another installed agent or model to continue.")}\n`);
    try {
      assistant = await configureEngineProfile();
      engine = createCliGenerationEngine(assistant.engine);
    } catch (error) {
      showSafeOperationError("AI help could not be refreshed.", error);
      await pause();
      return;
    }
  }

  banner("Building Alignment Proposal");
  console.log(`  Profile: ${c.cyan(draftName)}`);
  console.log(`  AI help: ${c.dim(engineProfileSummary(assistant))}`);
  console.log(`  ${c.dim(evaluateAssistedTaskRisk("harness-assessment", assistant.posture).notice)}`);
  console.log(`  ${c.dim("Scanning and generation are read-only. Nothing will be applied.")}\n`);

  try {
    const result = await withBrowseProgress(
      "Analyzing the harness and forging the reviewed profile",
      async () => {
        await probeGenerationEngine(engine, { model: assistant.model });
        return createAlignmentProposal({
          workspaceRoot: process.cwd(),
          runtimeHome: PATHS.runtimeHome,
          packageRoot: PACKAGE_ROOT,
          profileName,
          draftName,
          intent: {
            believedCurrentState,
            desiredState,
            boundaries: boundary ? [boundary] : [],
            includeProfileSuggestions: false,
          },
          engine,
          generationOptions: { model: assistant.model },
        });
      },
    );
    banner("Alignment Proposal Ready");
    console.log(`  ${c.green("✓")} Harness evidence collected.`);
    console.log(`  ${c.green("✓")} Reviewable ${draftName} profile generated.`);
    console.log(`  ${c.green("✓")} ${result.draft.migrationPreviews.length} agent migration(s) passed ownership checks.`);
    if (result.assessment.validationWarnings.length > 0) {
      console.log(`  ${c.yellow("!")} ${result.assessment.validationWarnings.length} assessment warning(s) need review.`);
    }
    console.log(`  ${c.dim("No live agent files were changed.")}\n`);
    const next = await select({
      message: "Next:",
      choices: [
        ...(result.draft.migrationPreviews.length > 0
          ? [{ name: "Review and align one agent", value: "align" }]
          : []),
        { name: "Open assessment and profile files", value: "open" },
        { name: "Back", value: "back" },
      ],
    });
    if (next === "align") {
      const drafts = await listMigrationDrafts(process.cwd());
      const draft = drafts.find((item) => item.path === result.draftDir);
      if (draft) await migrateAgentFromDraft([draft]);
    }
    if (next === "open") {
      const opened = openPathsInCode([result.assessmentDir, result.draftDir]);
      if (!opened) openPathInEditor(result.draftDir, "folder");
      await pause();
    }
  } catch (error) {
    showSafeOperationError("The alignment proposal could not be completed.", error);
    console.log(`  ${c.dim("No live agent files were changed.")}\n`);
    if (error instanceof AlignmentProposalError) {
      const action = await select({
        message: "Recovery:",
        choices: [
          { name: "Open the saved diagnostic bundle", value: "open" },
          { name: "Change AI help settings", value: "configure" },
          { name: "Back", value: "back" },
        ],
      });
      if (action === "open") {
        const opened = openPathsInCode([error.assessmentDir]);
        if (!opened) openPathInEditor(error.assessmentDir, "folder");
        await pause();
      }
      if (action === "configure") {
        try {
          await configureEngineProfile();
        } catch (configurationError) {
          showSafeOperationError("AI help could not be configured.", configurationError);
          await pause();
        }
      }
      return;
    }
    await pause();
  }
}

async function withBrowseProgress<T>(label: string, operation: () => Promise<T>): Promise<T> {
  if (!process.stdout.isTTY) return operation();
  const startedAt = Date.now();
  const frames = ["⚒", "✦", "✧", "✦"];
  let index = 0;
  const timer = setInterval(() => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    process.stdout.write(`\r  ${frames[index++ % frames.length]} ${label} · ${elapsed}s`);
  }, 250);
  try {
    return await operation();
  } finally {
    clearInterval(timer);
    process.stdout.write("\r\x1b[2K");
  }
}

async function migrateAgentFromDraft(
  drafts: Awaited<ReturnType<typeof listMigrationDrafts>>,
) {
  const draftPath = await select({
    message: "Alignment proposal:",
    choices: drafts.map((draft) => ({
      name: `${draft.name}  ${c.dim(`${draft.targets.length} agents`)}`,
      value: draft.path,
    })),
  });
  const draft = drafts.find((item) => item.path === draftPath)!;
  const target = await select({
    message: "Agent to align:",
    choices: draft.targets.map((name) => ({ name, value: name })),
  });

  banner(`Align ${target}`);
  let preview;
  try {
    preview = await applyProfileMigration({
      draftDir: draft.path,
      target,
      runtimeHome: PATHS.runtimeHome,
      homeDir: homedir(),
      apply: false,
    });
  } catch (error) {
    console.log(`  ${c.red("Cannot apply this proposal safely.")}`);
    console.log(`  ${c.dim(error instanceof Error ? error.message : String(error))}\n`);
    await pause();
    return;
  }

  console.log(`  ${c.green("✓")} Current file still matches the reviewed assessment.`);
  console.log(`  ${c.green("✓")} Only ${target} will change.`);
  console.log(`  ${c.green("✓")} A verified rollback point will be created.\n`);
  const reviewAction = await select({
    message: "Next:",
    choices: [
      { name: "Open proposed result", value: "open" },
      { name: `Apply to ${target}`, value: "apply" },
      { name: "Back", value: "back" },
    ],
  });
  if (reviewAction === "back") return;
  if (reviewAction === "open") {
    openPathInEditor(preview.previewPath, "file");
    await pause();
    return;
  }

  const confirmed = await confirm({
    message: `Apply the reviewed profile to ${target}?`,
    default: false,
  });
  if (!confirmed) {
    console.log(`\n  ${c.dim("No changes written.")}\n`);
    await pause();
    return;
  }
  let result;
  try {
    result = await applyProfileMigration({
      draftDir: draft.path,
      target,
      runtimeHome: PATHS.runtimeHome,
      homeDir: homedir(),
      apply: true,
    });
  } catch (error) {
    showSafeOperationError("Alignment was not applied.", error);
    await pause();
    return;
  }
  console.log(`\n  ${c.green("✓")} ${target} aligned.`);
  console.log(`  ${c.dim(`Rollback point: ${result.transactionId}`)}\n`);
  await pause();
}

async function rollbackAgentMigration(
  transactions: Awaited<ReturnType<typeof listMigrationTransactions>>,
) {
  const transactionId = await select({
    message: "Alignment to undo:",
    choices: transactions.map((transaction) => ({
      name: `${transaction.target}  ${c.dim(formatBrowseDate(transaction.createdAt))}`,
      value: transaction.id,
    })),
  });
  let preview;
  try {
    preview = await rollbackProfileMigration({
      transactionId,
      runtimeHome: PATHS.runtimeHome,
      homeDir: homedir(),
      apply: false,
    });
  } catch (error) {
    showSafeOperationError("This alignment cannot be undone automatically.", error);
    await pause();
    return;
  }
  banner(`Undo ${preview.target} Alignment`);
  console.log(`  ${c.green("✓")} The current file still matches this alignment.`);
  console.log(`  ${c.green("✓")} The original file passed its integrity check.\n`);
  const confirmed = await confirm({
    message: `Restore ${preview.target} to its previous state?`,
    default: false,
  });
  if (!confirmed) {
    console.log(`\n  ${c.dim("No changes written.")}\n`);
    await pause();
    return;
  }
  try {
    await rollbackProfileMigration({
      transactionId,
      runtimeHome: PATHS.runtimeHome,
      homeDir: homedir(),
      apply: true,
    });
  } catch (error) {
    showSafeOperationError("Rollback was not completed.", error);
    await pause();
    return;
  }
  console.log(`\n  ${c.green("✓")} ${preview.target} restored.\n`);
  await pause();
}

function formatBrowseDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
}

function showSafeOperationError(title: string, error: unknown): void {
  console.log(`\n  ${c.red("✗")} ${title}`);
  console.log(`  ${c.dim(error instanceof Error ? error.message : String(error))}\n`);
}

async function exportProfile() {
  banner("Export / Review Profile");
  const profiles = await loadProfiles();
  if (profiles.length === 0) {
    console.log("  No profiles found. Run forge first.\n");
    await pause();
    return;
  }

  const profileName = await select({
    message: "Profile to export:",
    choices: profiles.map((profile) => ({
      name: `${profile.name}${profile.isLocal ? c.yellow(" (local)") : c.dim(" (bundled)")}  ${c.dim(`${profile.include.length} fragments`)}`,
      value: profile.name,
    })),
  });

  runGentlesmith(["export", "--profile", profileName]);
  console.log("");
  await pause();
}

async function forgeProfile() {
  banner("Forge Profile");
  const profileName = await input({
    message: "What profile do you want to create?",
    default: "debugger",
    validate: (value) => value.trim().length > 0 || "Use a short profile name",
  });
  const mode = await select({
    message: "Forge mode:",
    choices: [
      { name: "Guided interview (recommended)", value: "guided" },
      { name: "Blank canvas", value: "blank" },
      { name: "Custom fragments", value: "custom" },
      { name: "Quick draft", value: "quick" },
    ],
  });
  const openWith = await select({
    message: "Open the handoff now?",
    choices: handoffChoices(),
  });
  const args = ["forge", profileName.trim()];
  if (mode === "blank") args.push("--blank");
  if (mode === "custom") args.push("--custom");
  if (mode === "quick") args.push("--quick");
  if (openWith !== "none") args.push("--open-with", openWith);
  runGentlesmith(args);
  console.log("");
  await pause();
}

function handoffChoices() {
  return [
    { name: "No — just create the bundle", value: "none" },
    { name: "Open workspace in editor", value: "editor" },
    { name: "Open with Codex", value: "codex" },
    { name: "Open with OpenCode", value: "opencode" },
    { name: "Open with Claude", value: "claude" },
    { name: "Open with Gemini", value: "gemini" },
  ];
}

async function modularizeAgentsProfile() {
  banner("Scan / Import Agent Instructions");
  const scan = await scanAgentSetup();
  const ordered = [...scan.candidates].sort((a, b) => candidateRank(a) - candidateRank(b));

  let source: string;
  if (ordered.length === 0) {
    console.log("  No known agent instruction files found.\n");
    source = await input({
      message: "Agent instructions path:",
      default: "AGENTS.md",
      validate: (value) => value.trim().length > 0 || "Provide an instructions path",
    });
  } else {
    console.log("  Found sources:\n");
    for (const candidate of ordered) {
      const icon = candidate.recommended ? c.green("✓") : candidate.kind === "generated" ? c.yellow("!") : c.dim("·");
      console.log(`  ${icon} ${candidate.path}`);
      console.log(`    ${candidate.kind} · ${candidate.reason}`);
      console.log(`    sections: import ${candidate.sections.import}, exclude ${candidate.sections.exclude}, review ${candidate.sections.review}`);
      for (const note of candidate.notes) console.log(`    ${c.dim(note)}`);
    }
    if (scan.warnings.length > 0) {
      console.log("\n  Warnings:");
      for (const warning of scan.warnings) console.log(`  ${c.yellow("!")} ${warning}`);
    }
    console.log("");

    source = await select({
      message: "Source to modularize:",
      choices: [
        ...ordered.map((candidate) => ({
          name: sourceChoiceLabel(candidate),
          value: candidate.path,
        })),
        { name: "Manual path", value: "__manual" },
        { name: "Back", value: "__back" },
      ],
    });
    if (source === "__back") return;
    if (source === "__manual") {
      source = await input({
        message: "Agent instructions path:",
        default: "AGENTS.md",
        validate: (value) => value.trim().length > 0 || "Provide an instructions path",
      });
    }
  }

  const profileName = await input({
    message: "Draft profile name:",
    default: "jarvis-draft",
    validate: (value) => /^[a-zA-Z0-9][a-zA-Z0-9-_ ]*$/.test(value.trim()) || "Use a short profile name",
  });
  const outDir = await input({
    message: "Draft output directory:",
    default: `.gentlesmith-v1-draft-${profileName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`,
    validate: (value) => value.trim().length > 0 || "Provide an output directory",
  });

  runGentlesmith([
    "import",
    profileName.trim(),
    "--source",
    source.trim(),
    "--out",
    outDir.trim(),
  ]);
  console.log("");
  await pause();
}

function candidateRank(candidate: SourceCandidate): number {
  if (candidate.recommended) return 0;
  if (candidate.kind === "project-overlay") return 1;
  if (candidate.kind === "unknown") return 2;
  return 3;
}

function sourceChoiceLabel(candidate: SourceCandidate): string {
  const prefix = candidate.recommended ? c.green("recommended") : candidate.kind === "generated" ? c.yellow("generated") : candidate.kind;
  return `${prefix}  ${candidate.path}  ${c.dim(`import ${candidate.sections.import}, review ${candidate.sections.review}`)}`;
}

async function improveProfile() {
  banner("Improve Profile");
  const profiles = (await loadProfiles()).filter((profile) => profile.isLocal);
  if (profiles.length === 0) {
    console.log("  No local profiles found. Run forge first.\n");
    await pause();
    return;
  }

  const profileName = await select({
    message: "Profile to improve:",
    choices: profiles.map((profile) => ({
      name: `${profile.name}${profile.description ? ` — ${profile.description}` : ""}`,
      value: profile.name,
    })),
  });

  const openWith = await select({
    message: "Open the handoff now?",
    choices: handoffChoices(),
  });
  const args = ["forge", "--profile", profileName];
  if (openWith !== "none") args.push("--open-with", openWith);
  runGentlesmith(args);
  console.log("");
  await pause();
}

async function patchProfile() {
  banner("Patch Profile");
  runGentlesmith(["patch"]);
  console.log("");
  await pause();
}

async function reviewPendingBundle() {
  banner("Review Pending Bundle");
  const bundles = await listWorkbenchBundles();
  if (bundles.length === 0) {
    console.log("  No forge/patch bundles found yet.\n");
    console.log(`  ${c.dim("Run `gentlesmith forge` or `gentlesmith patch` first.")}\n`);
    await pause();
    return;
  }

  const picked = await select({
    message: "Bundle to open:",
    choices: [
      ...bundles.map((bundle) => ({
        name: `${bundle.kind.padEnd(5)}  ${bundle.name}`,
        value: bundle.path,
      })),
      { name: "Back", value: "__back" },
    ],
  });
  if (picked === "__back") return;

  const handoff = join(picked, "handoff.md");
  const context = join(picked, "context.json");
  const opened = openPathsInCode([picked, handoff, context].filter((path) => existsSync(path)));
  if (!opened) {
    openPathInEditor(picked, "folder");
  }
  if (opened) console.log(`\n  ${c.green("✓")} Opened bundle workspace.`);
  console.log(`  ${c.dim(picked)}\n`);
  await pause();
}

async function listWorkbenchBundles(): Promise<BundleInfo[]> {
  const roots: Array<{ kind: BundleInfo["kind"]; path: string }> = [
    { kind: "forge", path: join(PATHS.runtimeHome, "forges") },
    { kind: "patch", path: join(PATHS.runtimeHome, "patches") },
  ];
  const bundles: BundleInfo[] = [];

  for (const root of roots) {
    if (!existsSync(root.path)) continue;
    const entries = await readdir(root.path, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const bundlePath = join(root.path, entry.name);
      if (!existsSync(join(bundlePath, "handoff.md"))) continue;
      bundles.push({
        kind: root.kind,
        name: entry.name,
        path: bundlePath,
        mtime: (await stat(bundlePath)).mtimeMs,
      });
    }
  }

  return bundles.sort((a, b) => b.mtime - a.mtime);
}

export async function runBrowse(): Promise<void> {
  await ensureRuntimeState(PATHS);
  while (true) {
    banner();
    const fragments = await discoverFragments();
    const profiles = await loadProfiles();
    const targets = await loadTargets();
    console.log(`  ${c.dim(`${fragments.length} fragments  ·  ${profiles.length} profiles  ·  ${targets.length} installed targets`)}\n`);
    const assistant = await loadEngineProfile(PATHS.engineProfileFile);
    console.log(`  ${c.dim(engineProfileSummary(assistant))}\n`);

    let action: string;
    try {
      action = await select({
        message: "What do you want to do?",
        choices: [
          new Separator(c.dim("── workbench ──")),
          { name: `${c.green("Create")} profile (guided / blank / custom)`, value: "forge" },
          { name: `${c.green("Scan/import")} personal agent instructions`, value: "modularize-agents" },
          { name: `${c.green("Improve")} profile`, value: "improve" },
          { name: `${c.green("Align")} agent setup`, value: "align-agent-setup" },
          { name: `${c.green("Apply")} profile switch`, value: "apply-profile" },
          { name: `${c.green("Review")} export/profile`, value: "export-profile" },
          { name: `${c.yellow("Open")} latest handoff bundle`, value: "bundle" },
          { name: `${c.dim("Advanced")} patch from skill / idea`, value: "patch" },
          new Separator(c.dim("── explore ──")),
          { name: `${c.cyan("◉")} Discovery snapshot`, value: "discovery" },
          { name: `${c.cyan("◉")} View fragments`, value: "fragments" },
          { name: `${c.cyan("◉")} View profiles`, value: "profiles" },
          { name: `${c.cyan("◉")} Inspect a profile`, value: "detail" },
          { name: `${c.cyan("◉")} View skills`, value: "skills" },
          { name: `${c.cyan("◉")} Advanced: view targets`, value: "targets" },
          new Separator(c.dim("── manage ──")),
          { name: `${c.green("✦")} AI help settings`, value: "assistant" },
          { name: `${c.green("✎")} Edit a profile`, value: "edit" },
          { name: `${c.green("+")} Advanced: create profile manually`, value: "create" },
          { name: `${c.green("+")} Advanced: new local fragment`, value: "scaffold" },
          new Separator(c.dim("── render ──")),
          { name: `${c.yellow("▶")} Advanced: dry-run low-level sync`, value: "dryrun" },
          { name: `${c.magenta("▶")} Advanced: apply current bindings`, value: "apply" },
          new Separator(""),
          { name: `${c.dim("exit")}`, value: "exit" },
        ],
      });
    } catch (err) {
      if (isExitPromptError(err)) break;
      throw err;
    }

    try {
      switch (action) {
        case "fragments": await showFragments(); break;
        case "forge": await forgeProfile(); break;
        case "modularize-agents": await modularizeAgentsProfile(); break;
        case "improve": await improveProfile(); break;
        case "align-agent-setup": await alignAgentSetup(); break;
        case "apply-profile": await applyProfile(); break;
        case "export-profile": await exportProfile(); break;
        case "patch": await patchProfile(); break;
        case "bundle": await reviewPendingBundle(); break;
        case "discovery": await showDiscovery(); break;
        case "profiles": await showProfiles(); break;
        case "detail": await profileDetail(); break;
        case "skills": await showSkills(); break;
        case "targets": await showTargets(); break;
        case "assistant": await showAssistantSettings(); break;
        case "edit": await editProfile(); break;
        case "create": await createProfile(); break;
        case "scaffold": await scaffoldFragment(); break;
        case "dryrun": await dryRun(); break;
        case "apply": await applyNow(); break;
        case "exit": clear(); return;
      }
    } catch (err) {
      if (isExitPromptError(err)) continue;
      throw err;
    }
  }
}

function isExitPromptError(err: unknown): err is ExitPromptErrorType {
  return typeof err === "object" && err !== null && (err as { name?: string }).name === "ExitPromptError";
}
