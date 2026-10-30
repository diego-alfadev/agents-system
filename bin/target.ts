#!/usr/bin/env bun

import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadProfileManifest } from "../src/domain/profile";
import {
  BLOCK_RE,
  FRAGMENT_MARKER_PREFIX,
  cloneTemplateTarget,
  listInstalledTargets,
  listTargetTemplates,
  loadProfile,
  loadInstalledTarget,
  resolveRuntimePaths,
  resolveUserPath,
  saveInstalledTarget,
  createInstalledTarget,
  targetRegistrationReviewCommand,
  stripManagedBlock,
  ensureRuntimeState,
  removeInstalledTarget,
  type TargetSpec,
} from "./runtime";
import { purgeOpenCodeGentlesmithAgents } from "./opencode";

import { applyTargetAdoption, previewTargetAdoption, rollbackTargetAdoption, readTargetRegistration } from "../src/application/target-registration";

function usage(): never {
  console.log("Usage:");
  console.log("  gentlesmith target list");
  console.log("  gentlesmith target add <template>");
  console.log("  gentlesmith target set-profile <name> <profile>");
  console.log("  gentlesmith target enable <name>");
  console.log("  gentlesmith target disable <name>");
  console.log("  gentlesmith target remove <name>");
  console.log("  gentlesmith target adopt <installed-name> [--confirm-preview-hash <sha256> --apply]");
  console.log("  gentlesmith target adopt-rollback <installed-name> --confirm-preview-hash <sha256> [--apply]");
  console.log("  gentlesmith target purge <name>");
  process.exit(1);
}

async function listTargets(): Promise<void> {
  const paths = resolveRuntimePaths();
  await ensureRuntimeState(paths);
  const templates = await listTargetTemplates(paths);
  const installed = new Map((await listInstalledTargets(paths)).map((target) => [target.name, target]));

  for (const template of templates) {
    const current = installed.get(template.name);
    const status = current ? (current.spec.enabled === false ? "installed, disabled" : "installed, enabled") : "template only";
    console.log(`${template.name.padEnd(18)} ${status}`);
    console.log(`  agent: ${template.spec.agent}`);
    console.log(`  profile: ${current?.spec.profile ?? template.spec.profile}`);
    console.log(`  dest: ${current?.spec.destination ?? template.spec.destination}`);
    console.log(`  mode: ${current?.spec.mode ?? template.spec.mode}`);
  }

  for (const [name, current] of installed) {
    if (templates.some((template) => template.name === name)) continue;
    const status = current.spec.enabled === false ? "installed, disabled" : "installed, enabled";
    console.log(`${name.padEnd(18)} ${status} (custom)`);
    console.log(`  agent: ${current.spec.agent}`);
    console.log(`  profile: ${current.spec.profile}`);
    console.log(`  dest: ${current.spec.destination}`);
    console.log(`  mode: ${current.spec.mode}`);
  }
}

async function addTarget(templateName?: string): Promise<void> {
  if (!templateName) usage();
  const paths = resolveRuntimePaths();
  await ensureRuntimeState(paths);

  const installed = await loadInstalledTarget(paths, templateName);
  if (installed) {
    if (!await readTargetRegistration(paths.runtimeHome, templateName)) {
      console.log(`Target already installed but not registered: ${templateName}`);
      console.log("Definition preserved; adoption requires explicit review.");
      console.log(`Review registration: ${targetRegistrationReviewCommand(paths, templateName)}`);
      return;
    }
    console.log(`Target already installed: ${templateName}`);
    return;
  }

  const spec = await cloneTemplateTarget(paths, templateName);
  await createInstalledTarget(paths, templateName, spec);
  console.log(`Installed target: ${templateName}`);
}

async function setTargetEnabled(name: string | undefined, enabled: boolean): Promise<void> {
  if (!name) usage();
  const paths = resolveRuntimePaths();
  await ensureRuntimeState(paths);
  const installed = await loadInstalledTarget(paths, name);
  if (!installed) {
    console.error(`Target not installed: ${name}`);
    process.exit(1);
  }

  const updated: TargetSpec = { ...installed.spec, enabled };
  await saveInstalledTarget(paths, name, updated);
  console.log(`${enabled ? "Enabled" : "Disabled"} target: ${name}`);
}

async function setTargetProfile(name: string | undefined, profileName: string | undefined): Promise<void> {
  if (!name || !profileName) usage();
  const paths = resolveRuntimePaths();
  await ensureRuntimeState(paths);
  const installed = await loadInstalledTarget(paths, name);
  if (!installed) {
    console.error(`Target not installed: ${name}`);
    process.exit(1);
  }

  try {
    if (existsSync(resolveUserPath(profileName)) && profileName.endsWith(".yaml")) {
      await loadProfileManifest(resolveUserPath(profileName));
    } else {
      await loadProfile(paths, profileName);
    }
  } catch {
    console.error(`Profile not found or invalid: ${profileName}`);
    process.exit(1);
  }

  await saveInstalledTarget(paths, name, {
    ...installed.spec,
    profile: profileName,
  });
  console.log(`Set target profile: ${name} → ${profileName}`);
}

async function removeTarget(name?: string): Promise<void> {
  if (!name) usage();
  const paths = resolveRuntimePaths();
  await ensureRuntimeState(paths);
  const installed = await loadInstalledTarget(paths, name);
  if (!installed) {
    console.error(`Target not installed: ${name}`);
    process.exit(1);
  }
  await removeInstalledTarget(paths, name);
  console.log(`Removed target definition: ${name}`);
}

async function purgeManagedBlock(spec: TargetSpec): Promise<void> {
  const destination = resolveUserPath(spec.destination);
  if (!existsSync(destination)) return;
  const current = await readFile(destination, "utf8");
  if (!BLOCK_RE.test(current)) return;

  const stripped = stripManagedBlock(current);
  const finalContent = stripped.length > 0 ? `${stripped}\n` : "";
  await writeFile(destination, finalContent, "utf8");
}

async function purgePerFragment(spec: TargetSpec): Promise<void> {
  const destination = resolveUserPath(spec.destination);
  if (!existsSync(destination)) return;
  const files = (await readdir(destination)).filter((file) => file.endsWith(".mdc"));
  for (const file of files) {
    const fullPath = join(destination, file);
    const content = await readFile(fullPath, "utf8");
    if (content.includes(FRAGMENT_MARKER_PREFIX)) {
      await unlink(fullPath);
    }
  }
}

async function purgeTarget(name?: string): Promise<void> {
  if (!name) usage();
  const paths = resolveRuntimePaths();
  await ensureRuntimeState(paths);
  const installed = await loadInstalledTarget(paths, name);
  if (!installed) {
    console.error(`Target not installed: ${name}`);
    process.exit(1);
  }

  if (installed.spec.mode === "per-fragment") {
    await purgePerFragment(installed.spec);
  } else if (installed.spec.mode === "opencode-agent") {
    await purgeOpenCodeGentlesmithAgents(installed.spec.destination);
  } else {
    await purgeManagedBlock(installed.spec);
  }
  console.log(`Purged rendered output for target: ${name}`);
}

function shellQuote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

async function adopt(args: string[], rollback: boolean): Promise<void> {
  const [name, ...flags] = args;
  if (!name || name.startsWith("--")) throw new Error("target adoption requires an installed target name.");
  let hash: string | undefined;
  let apply = false;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === "--apply" && !apply) { apply = true; continue; }
    if (flags[i] === "--confirm-preview-hash" && hash === undefined && flags[i + 1] && !flags[i + 1].startsWith("--")) {
      hash = flags[++i]; continue;
    }
    throw new Error("Unknown or ambiguous target adoption flags.");
  }
  if ((apply || rollback) && !hash) throw new Error("Explicit --confirm-preview-hash confirmation is required.");
  if (!apply && !rollback && hash) throw new Error("Use --apply with confirmation or preview without confirmation.");
  const { runtimeHome } = resolveRuntimePaths();
  const replay = `GENTLESMITH_HOME=${shellQuote(runtimeHome)} gentlesmith target`;
  if (rollback) {
    const result = await rollbackTargetAdoption(runtimeHome, name, hash!, apply);
    console.log(`${apply ? "Rollback applied" : "Rollback preview"}: ${result.recordPath}`);
    console.log("Restores only the prior target registration; target YAML and agent files are unchanged.");
    if (!apply) console.log(`Apply after review: ${replay} adopt-rollback ${shellQuote(name)} --confirm-preview-hash ${hash} --apply`);
  } else if (apply) {
    const result = await applyTargetAdoption(runtimeHome, name, hash!);
    console.log(`Target adoption ${result.changed ? "recorded" : "already recorded"}: ${name}`);
    console.log(`Backup: ${result.backupPath}`);
    console.log(`Receipt: ${result.receiptPath}`);
    console.log(`Rollback preview: ${replay} adopt-rollback ${shellQuote(name)} --confirm-preview-hash ${hash}`);
  } else {
    const p = await previewTargetAdoption(runtimeHome, name);
    console.log(`Adopt installed target: ${name}`);
    console.log(`Runtime root: ${p.resource.root.path} (device=${p.resource.root.dev}, inode=${p.resource.root.ino})`);
    console.log(`Canonical resource: ${p.resource.canonicalPath} (device=${p.resource.dev}, inode=${p.resource.ino})`);
    console.log(`Source SHA-256: ${p.resource.sha256}`);
    console.log("Effect: register this exact target definition for future profile scalar only binding.");
    console.log("Record-only adoption does not edit agent instruction files or target YAML; no other target or root is authorized.");
    console.log("Local integrity checks are not historical ownership proof or protection against another process running as you.");
    console.log(`Exact target definition bytes (base64, ${p.resource.byteLength} bytes): ${p.sourceBase64}`);
    console.log(`Exact UTF-8 text (JSON escaped): ${JSON.stringify(Buffer.from(p.sourceBase64, "base64").toString("utf8"))}`);
    console.log(`Preview: ${p.previewPath}`);
    console.log(`Preview SHA-256: ${p.previewHash}`);
    console.log(`Apply after review: ${replay} adopt ${shellQuote(name)} --confirm-preview-hash ${p.previewHash} --apply`);
  }
}

export async function runTarget(args: string[]): Promise<void> {
  if (!["adopt", "adopt-rollback"].includes(args[0] ?? "") && args.some(arg => arg === "--confirm-preview-hash" || arg.startsWith("--confirm-preview-hash="))) {
    throw new Error("Adoption confirmation is only supported by target adopt/adopt-rollback.");
  }
  const [subcommand, name, value] = args;
  switch (subcommand) {
    case "adopt":
      await adopt(args.slice(1), false);
      return;
    case "adopt-rollback":
      await adopt(args.slice(1), true);
      return;
    case "list":
      await listTargets();
      return;
    case "add":
      await addTarget(name);
      return;
    case "set-profile":
      await setTargetProfile(name, value);
      return;
    case "enable":
      await setTargetEnabled(name, true);
      return;
    case "disable":
      await setTargetEnabled(name, false);
      return;
    case "remove":
      await removeTarget(name);
      return;
    case "purge":
      await purgeTarget(name);
      return;
    default:
      usage();
  }
}
