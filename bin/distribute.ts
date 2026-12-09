#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { readdir, readFile, realpath, writeFile, lstat } from "node:fs/promises";
import { existsSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, join, isAbsolute, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYAML, isMap, isScalar, parseDocument } from "yaml";
import { renderManagedMarkdown } from "../src/adapters/markdown-managed-block";
import { loadProfileManifest, type ProfileAdoption } from "../src/domain/profile";
import { composeAdoptionFinal, planAdoptionSpan, planLegacyRegionAdoption, proveAdoptionFootprint, wrapAdoptedBlock, type AdoptionSpan } from "../src/application/adopt-existing";
import { buildResourceGraph } from "../src/domain/resource-graph";
import { BLOCK_START, BLOCK_END, FRAGMENT_MARKER_PREFIX, PACKAGE_ROOT, listInstalledTargets, listLocalProfiles, loadProfile, resolveFragmentPath, resolveRuntimePaths, resolveUserPath, writeRuntimeFile, type NamedTarget, type ProfileSpec, type TargetSpec, loadInstalledTarget } from "./runtime";
import { runTarget } from "./target";
import { planOpenCodeProfiles, summarizeOpenCodeProfilesPlan } from "./opencode";
import { homedir } from "node:os";
import { applyProfileV1Transaction, assertProfileV1ResourceSeparation, assertProfileV1Preview, persistProfileV1Preview, previewHash, readPersistedProfileV1Intent, recoverProfileV1Transaction, replayProfileV1Transaction, snapshotRegular, undoCompletedProfileV1Transaction, type ProfileV1UndoResources } from "../src/application/profile-v1-transaction";
import { previewTargetAdoption, applyTargetAdoption, readTargetRegistration } from "../src/application/target-registration";
import { type GuideView } from "../src/domain/guide-view";
import type { GuideOperations } from "./guide";
import { observeDeploymentStatus } from "../src/application/deployment-status";
import { exactProfileScalarEdit, proveWriteFootprint } from "../src/domain/write-footprint";
import { assertMarkerFreePayload, inspectManagedRegions, inspectManagedRegionBytes, spliceGentlesmithBytes, type ManagedInspection } from "../src/domain/managed-regions";
import { prepareOwnershipPreflight, revalidateOwnershipPreflight, type OwnershipEvidenceProvider, type OwnershipPreflightClaim } from "../src/application/ownership-preflight";
import { inspectFilesystemIdentity, primaryFilesystemResourceKey, revalidateFilesystemIdentity, type FilesystemIdentityInput } from "../src/adapters/node-filesystem-identity";
import { assertDestinationLinkUnchanged, resolveDestinationLink, type DestinationLink } from "../src/adapters/destination-link";
import { createGentleAiVersionObserver } from "../src/adapters/gentle-ai-version-observer";
import { createLocalManagerOwnershipEvidenceProviders, scopeManagerEvidenceToWrite } from "../src/adapters/local-manager-ownership-evidence";
import { FILE_SCOPED_GENTLE_AI_VERSIONS, SUPPORTED_GENTLE_AI_VERSIONS } from "../src/domain/gentle-ai-compatibility";
import { type OwnershipClaim, type OwnershipEvidenceBatch, type OwnershipEvidenceDiagnostic, type OwnershipSourceSnapshot } from "../src/domain/ownership";

const PATHS = resolveRuntimePaths();

const KNOWN_FRONTMATTER_KEYS = new Set(["scope", "condition", "description", "globs", "alwaysApply"]);

type ChangeType = "create" | "replace-block" | "prepend-block" | "append-block" | "adopt-span" | "noop";

interface RenderPlan {
  targetName: string;
  target: TargetSpec;
  profile: ProfileSpec;
  destinationResolved: string;
  composed: string;
  block: string;
  adoption?: AdoptionSpan;
  warnings: string[];
  finalContent: string;
  preExisting: boolean;
  changeType: ChangeType;
  preservedLines: number;
}

interface PerFragmentPlan {
  targetName: string;
  target: TargetSpec;
  profile: ProfileSpec;
  destinationDir: string;
  operations: Array<{ kind: "create" | "update" | "delete"; path: string; content?: string }>;
}

async function persistPerFragmentPreview(plan: PerFragmentPlan): Promise<void> {
  const lines = [
    `# gentlesmith per-fragment preview: ${plan.targetName}`,
    "",
    `profile: ${plan.profile.name}`,
    `destination: ${plan.destinationDir}`,
    "",
    "## Operations",
    "",
  ];

  if (plan.operations.length === 0) {
    lines.push("No changes.", "");
  } else {
    for (const op of plan.operations) {
      lines.push(`### ${op.kind.toUpperCase()} ${op.path}`, "");
      if (op.kind === "delete") {
        lines.push("Stale Gentlesmith-managed fragment would be deleted.", "");
      } else {
        lines.push("```md", op.content ?? "", "```", "");
      }
    }
  }

  await writeRuntimeFile(join(PATHS.renderedDir, `${plan.targetName}.md`), lines.join("\n"));
}

function isGentlesmithRepo(dir: string): boolean {
  return (
    existsSync(join(dir, "bin/distribute.ts")) &&
    existsSync(join(dir, "fragments")) &&
    existsSync(join(dir, "profiles"))
  );
}

function parseFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const fenceRe = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
  const match = fenceRe.exec(raw);
  if (!match) return { meta: {}, body: raw };

  const body = raw.slice(match[0].length);
  try {
    const parsed = parseYAML(match[1]);
    const meta = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
    return { meta, body };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`  WARNING: malformed frontmatter (treated as none): ${message}`);
    return { meta: {}, body: raw };
  }
}

async function composeFragments(profile: ProfileSpec, agentName: string): Promise<string> {
  const parts: string[] = [];
  for (const ref of profile.include) {
    if (ref.includes("..")) throw new Error(`Fragment ref must not contain "..": ${ref}`);
    const path = resolveFragmentPath(PATHS, ref);
    if (!existsSync(path)) throw new Error(`Fragment not found: ${ref}`);

    const source = path.startsWith(PATHS.localFragmentsDir) ? "local" : "repo";
    const raw = await readFile(path, "utf8");
    const { meta, body } = parseFrontmatter(raw);

    for (const key of Object.keys(meta)) {
      if (!KNOWN_FRONTMATTER_KEYS.has(key)) {
        console.warn(`  WARNING: fragment ${ref} has unrecognized frontmatter key: "${key}"`);
      }
    }

    if (meta.scope !== undefined && meta.scope !== null) {
      const scopes = Array.isArray(meta.scope) ? meta.scope : [meta.scope];
      if (!scopes.includes(agentName)) continue;
    }

    const content = body.trim();
    if (content.length === 0) continue;
    parts.push(`<!-- fragment: ${ref} (${source}) -->\n${content}`);
  }
  return parts.join("\n\n");
}

function wrapManagedBlock(body: string): string {
  return `${BLOCK_START}\n\n${body}\n\n${BLOCK_END}`;
}

async function loadInstalledTargetsFiltered(filter?: string) {
  const targets = await listInstalledTargets(PATHS);
  return targets
    .filter((target) => target.spec.enabled !== false)
    .filter((target) => !filter || target.name === filter);
}

function destinationCollisionKey(target: TargetSpec): string | null {
  if (target.mode === "opencode-agent") return null;
  const kind = target.mode === "per-fragment" ? "dir" : "file";
  return `${kind}:${resolveUserPath(target.destination)}`;
}

function assertNoTargetDestinationCollisions(targets: NamedTarget[]): void {
  const byDestination = new Map<string, NamedTarget[]>();
  for (const target of targets) {
    const key = destinationCollisionKey(target.spec);
    if (!key) continue;
    byDestination.set(key, [...(byDestination.get(key) ?? []), target]);
  }

  const collisions = Array.from(byDestination.values()).filter((group) => group.length > 1);
  if (collisions.length === 0) return;

  console.error("ERROR: multiple enabled targets write to the same destination.");
  console.error("Disable one target or change its destination before syncing/applying.\n");
  for (const group of collisions) {
    console.error(`destination: ${resolveUserPath(group[0].spec.destination)}`);
    for (const target of group) {
      console.error(`  - ${target.name} (agent=${target.spec.agent}, profile=${target.spec.profile}, mode=${target.spec.mode})`);
    }
    console.error("");
  }
  process.exit(1);
}

async function loadComposableProfile(profileRef: string, agentName: string, targetName?: string): Promise<{ profile: ProfileSpec; composed: string; warnings: string[]; adoption?: ProfileAdoption }> {
  if (isProfileV1Path(profileRef)) {
    const profilePath = resolveUserPath(profileRef);
    const profileV1 = await loadProfileManifest(profilePath);
    const declaredTargets = Object.keys(profileV1.targets ?? {});
    const renderTarget = chooseProfileV1Target(profileV1.targets, targetName, agentName);
    const graph = await buildResourceGraph(profileV1, { baseDir: dirname(profilePath) });
    const rendered = renderManagedMarkdown({ graph, targetName: renderTarget });
    return {
      profile: {
        name: profileV1.name,
        description: profileV1.description,
        include: graph.nodes.map((node) => node.ref),
      },
      composed: profileV1.adoption ? rendered.content : rendered.content.trim(),
      ...(profileV1.adoption ? { adoption: profileV1.adoption } : {}),
      warnings: [
        ...graph.warnings,
        ...rendered.warnings,
        ...(declaredTargets.length === 0 ? ["Profile v1 declares no targets; rendered with markdown-managed-block fallback."] : []),
      ],
    };
  }

  const profile = await loadProfile(PATHS, profileRef);
  return { profile, composed: await composeFragments(profile, agentName), warnings: [] };
}

function chooseProfileV1Target(
  targets: Record<string, unknown> | undefined,
  targetName: string | undefined,
  agentName: string,
): string {
  if (!targets || Object.keys(targets).length === 0) return targetName ?? agentName;
  if (targetName && targetName in targets) return targetName;
  if (agentName in targets) return agentName;
  throw new Error(`Profile v1 does not declare target ${targetName ?? agentName}.`);
}

function isProfileV1Path(input: string): boolean {
  return existsSync(resolveUserPath(input)) && input.endsWith(".yaml");
}

async function planTarget(name: string, target: TargetSpec, args: string[]): Promise<RenderPlan | null> {
  const { profile, composed, warnings, adoption: adoptedProfile } = await loadComposableProfile(target.profile, target.agent, name);
  assertMarkerFreePayload(composed, `Target ${name}`);
  const block = adoptedProfile ? wrapAdoptedBlock(composed) : wrapManagedBlock(composed);
  const destinationResolved = resolveUserPath(target.destination);

  const destDir = target.destination.startsWith("./") ? process.cwd() : dirname(destinationResolved);
  if (target.destination.startsWith("./") && isGentlesmithRepo(destDir) && !args.includes("--force")) {
    console.log(`\n━━━ target: ${name} (agent=${target.agent}) ━━━`);
    console.warn("  SKIPPED — running inside gentlesmith repo (use --force to override)");
    return null;
  }

  const preExisting = existsSync(destinationResolved);
  const sourceBytes = preExisting ? await readFile(destinationResolved) : Buffer.alloc(0);
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(sourceBytes); }
  catch { throw new Error(`Target ${name} destination ${destinationResolved} is not valid UTF-8; refusing to rewrite foreign bytes.`); }
  const sourceInspection = inspectManagedRegions(source);
  assertValidManagedDocument(sourceInspection, `Target ${name} destination ${destinationResolved}`);

  const existingSpan = sourceInspection.spans.find((span) => span.owner === "gentlesmith");
  let adoption: AdoptionSpan | undefined;
  if (adoptedProfile && !existingSpan) {
    // First apply of an adopted profile replaces the hand-written span in place;
    // afterwards the region exists and the ordinary in-place replacement applies.
    adoption = planAdoptionSpan(sourceBytes);
    if (adoption.adoptedSha256 !== adoptedProfile.sourceSha256 || !adoption.adopted.equals(Buffer.from(composed, "utf8"))) {
      throw new Error(`Target ${name} destination no longer holds the adopted bytes; run gentlesmith adopt --target ${name} again.`);
    }
  }
  const splice = adoption
    ? { bytes: composeAdoptionFinal(adoption, Buffer.from(block, "utf8")), changed: true }
    : spliceGentlesmithBytes(
      sourceBytes,
      sourceInspection,
      Buffer.from(block, "utf8"),
      target.mode === "prepend" ? "prepend" : "append",
    );
  const finalContent = Buffer.from(splice.bytes).toString("utf8");
  const finalInspection = inspectManagedRegions(finalContent);
  assertValidManagedDocument(finalInspection, `Target ${name} final document`);
  if (finalInspection.spans.filter((span) => span.owner === "gentlesmith").length !== 1) {
    throw new Error(`Target ${name} final document must contain exactly one Gentlesmith managed region.`);
  }

  const changeType: ChangeType = adoption
    ? "adopt-span"
    : !preExisting
    ? "create"
    : !splice.changed
      ? "noop"
      : existingSpan
        ? "replace-block"
        : target.mode === "prepend"
          ? "prepend-block"
          : "append-block";
  const preserved = adoption
    ? adoption.remainder.toString("utf8")
    : existingSpan
    ? source.slice(0, existingSpan.range.utf16Start) + source.slice(existingSpan.range.utf16End)
    : source;
  const preservedLines = preserved.length === 0 ? 0 : preserved.split("\n").length;

  return {
    targetName: name,
    target,
    profile,
    destinationResolved,
    composed,
    block,
    ...(adoption ? { adoption } : {}),
    warnings,
    finalContent,
    preExisting,
    changeType,
    preservedLines,
  };
}

function summarize(plan: RenderPlan, apply: boolean) {
  const lines = plan.finalContent.split("\n").length;
  const blockLines = plan.block.split("\n").length;
  const verb = apply ? "WRITE" : "WOULD";
  const actionLabel: Record<ChangeType, string> = {
    create: `${verb} CREATE`,
    "replace-block": `${verb} REPLACE BLOCK`,
    "prepend-block": `${verb} PREPEND BLOCK`,
    "append-block": `${verb} APPEND BLOCK`,
    "adopt-span": `${verb} ADOPT HAND-WRITTEN SPAN`,
    noop: "NO CHANGES",
  };

  console.log(`\n━━━ target: ${plan.targetName} (agent=${plan.target.agent}) ━━━`);
  console.log(`  profile:      ${plan.profile.name}`);
  console.log(`  mode:         ${plan.target.mode}`);
  console.log(`  fragments:    ${plan.profile.include.length} included`);
  console.log(`  destination:  ${plan.destinationResolved}`);
  console.log(`  pre-existing: ${plan.preExisting ? "yes" : "no"}`);
  console.log(`  action:       ${actionLabel[plan.changeType]}`);
  console.log(`  block lines:  ${blockLines}`);
  console.log(`  total lines:  ${lines}`);
  if (plan.preservedLines > 0) console.log(`  preserved:    ${plan.preservedLines} lines outside block`);
  for (const warning of plan.warnings) console.warn(`  WARNING: ${warning}`);
}

function slugify(ref: string): string {
  return ref.replace(/\//g, "-");
}

function projectFrontmatterToMdc(meta: Record<string, unknown>, body: string): Record<string, unknown> {
  const mdc: Record<string, unknown> = {};
  if (typeof meta.description === "string") mdc.description = meta.description;
  else mdc.description = /^#\s+(.+)/m.exec(body)?.[1];
  if (meta.globs !== undefined) mdc.globs = meta.globs;
  mdc.alwaysApply = meta.alwaysApply === true;
  return mdc;
}

function composeMdcContent(ref: string, frontmatter: Record<string, unknown>, body: string): string {
  const lines = Object.entries(frontmatter)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => {
      if (typeof value === "boolean") return `${key}: ${value}`;
      if (Array.isArray(value)) return `${key}: ${JSON.stringify(value)}`;
      return `${key}: "${value}"`;
    });
  const marker = `${FRAGMENT_MARKER_PREFIX}${ref} -->`;
  return `---\n${lines.join("\n")}\n---\n${marker}\n${body.trim()}\n`;
}

async function planPerFragmentTarget(name: string, target: TargetSpec, args: string[]): Promise<PerFragmentPlan | null> {
  const profile = await loadProfile(PATHS, target.profile);
  const destinationDir = resolveUserPath(target.destination);

  if (target.destination.startsWith("./") && isGentlesmithRepo(process.cwd()) && !args.includes("--force")) {
    console.log(`\n━━━ target: ${name} (agent=${target.agent}, mode=per-fragment) ━━━`);
    console.warn("  SKIPPED — running inside gentlesmith repo (use --force to override)");
    return null;
  }

  const desiredFiles = new Map<string, string>();
  for (const ref of profile.include) {
    if (ref.includes("..")) throw new Error(`Fragment ref must not contain "..": ${ref}`);
    const path = resolveFragmentPath(PATHS, ref);
    if (!existsSync(path)) throw new Error(`Fragment not found: ${ref}`);
    const raw = await readFile(path, "utf8");
    const { meta, body } = parseFrontmatter(raw);

    if (meta.scope !== undefined && meta.scope !== null) {
      const scopes = Array.isArray(meta.scope) ? meta.scope : [meta.scope];
      if (!scopes.includes(target.agent)) continue;
    }

    const content = body.trim();
    if (!content) continue;
    const rendered = composeMdcContent(ref, projectFrontmatterToMdc(meta, content), content);
    assertMarkerFreePayload(rendered, `Target ${name} fragment ${ref}`);
    desiredFiles.set(join(destinationDir, `${slugify(ref)}.mdc`), rendered);
  }

  const operations: PerFragmentPlan["operations"] = [];
  for (const [filePath, content] of desiredFiles) {
    if (!existsSync(filePath)) operations.push({ kind: "create", path: filePath, content });
    else if (await readFile(filePath, "utf8") !== content) operations.push({ kind: "update", path: filePath, content });
  }

  if (existsSync(destinationDir)) {
    const existingFiles = (await readdir(destinationDir)).filter((file) => file.endsWith(".mdc"));
    for (const file of existingFiles) {
      const fullPath = join(destinationDir, file);
      if (desiredFiles.has(fullPath)) continue;
      const content = await readFile(fullPath, "utf8");
      if (hasStructuralGentlesmithFragmentMarker(content)) operations.push({ kind: "delete", path: fullPath });
    }
  }

  return { targetName: name, target, profile, destinationDir, operations };
}

function summarizePerFragment(plan: PerFragmentPlan, apply: boolean) {
  const verb = apply ? "WRITE" : "WOULD";
  const creates = plan.operations.filter((op) => op.kind === "create");
  const updates = plan.operations.filter((op) => op.kind === "update");
  const deletes = plan.operations.filter((op) => op.kind === "delete");

  console.log(`\n━━━ target: ${plan.targetName} (agent=${plan.target.agent}, mode=per-fragment) ━━━`);
  console.log(`  profile:      ${plan.profile.name}`);
  console.log(`  destination:  ${plan.destinationDir}`);
  console.log(`  fragments:    ${plan.profile.include.length} included`);
  if (plan.operations.length === 0) {
    console.log("  action:       NO CHANGES");
    return;
  }

  console.log(`  action:       ${verb} ${creates.length} create / ${updates.length} update / ${deletes.length} delete`);
  for (const op of creates) console.log(`    + ${basename(op.path)}  (create)`);
  for (const op of updates) console.log(`    ~ ${basename(op.path)}  (update)`);
  for (const op of deletes) console.log(`    - ${basename(op.path)}  (delete — stale)`);
}

async function persistRendered(plan: RenderPlan) {
  await writeRuntimeFile(join(PATHS.renderedDir, `${plan.targetName}.md`), plan.finalContent);
}

async function buildOpenCodeProfileInputs(agentName: string, requiredProfileName?: string) {
  const localProfiles = await listLocalProfiles(PATHS);
  const names = new Set<string>(localProfiles.map((profile) => profile.name));
  if (requiredProfileName) names.add(requiredProfileName);
  if (names.size === 0) names.add("jarvis");

  const out: Array<{ profile: ProfileSpec; prompt: string }> = [];
  for (const name of Array.from(names).sort()) {
    const profile = await loadProfile(PATHS, name);
    const prompt = await composeFragments(profile, agentName);
    assertMarkerFreePayload(prompt, `OpenCode profile ${name}`);
    out.push({ profile, prompt });
  }
  return out;
}

function runUpdate(): void {
  if (!existsSync(join(PACKAGE_ROOT, ".git"))) {
    console.error("ERROR: gentlesmith was not installed via git clone — cannot self-update.");
    console.error("To update a global beta install: bun add -g gentlesmith@beta");
    process.exit(1);
  }

  console.log(`gentlesmith — UPDATE (repo: ${PACKAGE_ROOT})\n`);
  console.log("→ git pull");
  const pull = spawnSync("git", ["pull"], { cwd: PACKAGE_ROOT, stdio: "inherit" });
  if (pull.status !== 0) process.exit(pull.status ?? 1);

  console.log("\n→ bun install");
  const install = spawnSync("bun", ["install"], { cwd: PACKAGE_ROOT, stdio: "inherit" });
  if (install.status !== 0) process.exit(install.status ?? 1);
  console.log("\ngentlesmith updated.");
}

function invokeSkillsBridge(skills: string[], options: { apply: boolean; install: boolean }) {
  const unique = Array.from(new Set(skills.filter((skill) => typeof skill === "string" && skill.trim().length > 0)));
  if (unique.length === 0) return;

  console.log(`\n━━━ skills-bridge (${unique.length} declared) ━━━`);
  if (!options.install) {
    for (const skill of unique) console.log(`  declared: ${skill}`);
    console.log("  no install side effects; use `gentlesmith skills install` to install declared skills");
    return;
  }

  if (!options.apply) {
    for (const skill of unique) console.log(`  would install: ${skill}`);
    console.log("  dry-run only; use `gentlesmith skills install` to install declared skills");
    return;
  }

  const probe = spawnSync("npx", ["--yes", "skills", "--version"], { stdio: "ignore" });
  if (probe.error || probe.status !== 0) {
    console.warn("  WARNING: `npx skills` not available — skipping skills-bridge.");
    console.warn("  See https://skills.sh");
    return;
  }

  for (const skill of unique) {
    console.log(`  installing globally: ${skill}`);
    const result = spawnSync("npx", ["--yes", "skills", "add", "-g", skill], { stdio: "inherit" });
    if (result.status !== 0) console.warn(`  WARNING: failed to install ${skill} (continuing).`);
  }
}

async function runSync(rawArgs: string[]) {
  const args = [...rawArgs];
  if (args.includes("--apply")) {
    throw new Error("unsupported target deployment route: sync --apply is retired; use Profile v1 preview and hash-bound apply for managed-block/prepend targets. Per-fragment and OpenCode deployment are unsupported in this beta.");
  }
  rejectOwnershipOverride(args);
  const apply = args.includes("--apply");
  const installSkills = args.includes("--install-skills");
  rejectInlineSkillInstall(apply, installSkills);
  const targetIdx = args.indexOf("--target");
  const filter = targetIdx >= 0 ? args[targetIdx + 1] : undefined;

  console.log(`gentlesmith — ${apply ? "APPLY" : "DRY-RUN"}${filter ? ` (target=${filter})` : ""}`);
  const targets = await loadInstalledTargetsFiltered(filter);
  if (targets.length === 0) {
    if (filter) {
      const installed = (await listInstalledTargets(PATHS)).find((target) => target.name === filter);
      if (installed?.spec.enabled === false) {
        console.log(`Target is installed but disabled: ${filter}. Use \`gentlesmith target enable ${filter}\`.`);
        return;
      }
      console.log(`Target not installed: ${filter}. Use \`gentlesmith target add <template>\` or \`gentlesmith target list\`.`);
      return;
    }
    console.log("No installed targets found. Use `gentlesmith init` or `gentlesmith target add <template>`.");
    return;
  }

  const collectedSkills: string[] = [];
  const seenProfiles = new Set<string>();
  const plans: SyncPlan[] = [];
  assertNoTargetDestinationCollisions(targets);

  for (const target of targets) {
    const { name, spec } = target;
    if (spec.mode === "opencode-agent") {
      const profiles = await buildOpenCodeProfileInputs(spec.agent, spec.profile);
      const plan = await planOpenCodeProfiles(spec.destination, profiles);
      summarizeOpenCodeProfilesPlan(plan, apply);
      plans.push({ kind: "opencode", target, plan });
    } else if (spec.mode === "per-fragment") {
      const plan = await planPerFragmentTarget(name, spec, args);
      if (!plan) continue;
      summarizePerFragment(plan, apply);
      plans.push({ kind: "per-fragment", target, plan });
    } else {
      const plan = await planTarget(name, spec, args);
      if (!plan) continue;
      summarize(plan, apply);
      plans.push({ kind: "managed", target, plan });
    }

    if (!seenProfiles.has(spec.profile)) {
      seenProfiles.add(spec.profile);
      if (!isProfileV1Path(spec.profile)) {
        const profile = await loadProfile(PATHS, spec.profile);
        if (Array.isArray(profile.skills)) collectedSkills.push(...profile.skills);
      }
    }
  }

  await authorizeCommandWrites(`sync:${filter ?? "all"}`, plans, { command: "sync", apply });
  await assertPreviewDestinationsSeparated(plans.filter((item) => !isNoopSyncPlan(item)), await listInstalledTargets(PATHS));
  for (const plan of plans) await persistSyncPreview(plan);
  invokeSkillsBridge(collectedSkills, { apply, install: installSkills });
  console.log(`\nRendered previews saved to: ${PATHS.renderedDir}`);
  if (!apply) console.log("This is a dry-run only. For supported managed-block/prepend targets, use `gentlesmith v1 preview` then its hash-bound `gentlesmith v1 apply` action. Per-fragment and OpenCode deployment are unsupported in this beta.");
}

interface ApplyArgs {
  profileName?: string;
  apply: boolean;
  installSkills: boolean;
  targetNames: string[];
}

type ApplyPlan =
  | { kind: "managed"; target: NamedTarget; updatedSpec: TargetSpec; plan: RenderPlan }
  | { kind: "per-fragment"; target: NamedTarget; updatedSpec: TargetSpec; plan: PerFragmentPlan }
  | { kind: "opencode"; target: NamedTarget; updatedSpec: TargetSpec; plan: Awaited<ReturnType<typeof planOpenCodeProfiles>> };

async function persistApplyPreview(item: ApplyPlan): Promise<void> {
  if (item.kind === "managed") {
    await persistRendered(item.plan);
    return;
  }
  if (item.kind === "opencode") {
    await writeRuntimeFile(join(PATHS.renderedDir, `${item.target.name}.md`), item.plan.finalContent);
    return;
  }

  await persistPerFragmentPreview(item.plan);
}

async function runApply(rawArgs: string[]): Promise<void> {
  if (rawArgs.includes("--apply")) throw new Error("unsupported target deployment route: root apply --apply is retired; use Profile v1 preview and hash-bound apply.");
  if (rawArgs.includes("--apply")) {
    throw new Error("unsupported target deployment route: root apply --apply is retired; use Profile v1 preview and hash-bound apply for managed-block/prepend targets. Per-fragment and OpenCode deployment are unsupported in this beta.");
  }
  rejectOwnershipOverride(rawArgs);
  const args = parseApplyArgs(rawArgs);
  rejectInlineSkillInstall(args.apply, args.installSkills);
  if (!args.profileName) {
    console.error("Usage: gentlesmith apply <profile> [--target <name>] [--install-skills] (read-only legacy preview)");
    process.exit(1);
  }

  const profileName = await resolveProfileAlias(args.profileName);

  const installed = await listInstalledTargets(PATHS);
  const enabled = installed.filter((target) => target.spec.enabled !== false);
  const targets = resolveApplyTargets(enabled, args);

  if (targets.length === 0) {
    console.log("No switchable targets found.");
    console.log("Use `gentlesmith target list` to inspect installed targets.");
    return;
  }

  const updatedTargets = targets.map((target) => ({
    ...target,
    spec: { ...target.spec, profile: profileName },
  }));
  assertNoTargetDestinationCollisions(updatedTargets);

  console.log(`gentlesmith — PROFILE SWITCH ${args.apply ? "APPLY" : "DRY-RUN"}`);
  console.log(`profile: ${profileName}`);

  const plans: ApplyPlan[] = [];
  for (const target of updatedTargets) {
    const previousProfile = targets.find((item) => item.name === target.name)?.spec.profile ?? "(unknown)";
    console.log(`\n━━━ switch target: ${target.name} ━━━`);
    console.log(`  profile: ${previousProfile} → ${profileName}`);

    if (target.spec.mode === "opencode-agent") {
      const profiles = await buildOpenCodeProfileInputs(target.spec.agent, target.spec.profile);
      const plan = await planOpenCodeProfiles(target.spec.destination, profiles, { defaultProfileName: target.spec.profile });
      summarizeOpenCodeProfilesPlan(plan, args.apply);
      console.log("  behavior:     registers Gentlesmith profiles and switches OpenCode default_agent");
      plans.push({ kind: "opencode", target, updatedSpec: target.spec, plan });
    } else if (target.spec.mode === "per-fragment") {
      const plan = await planPerFragmentTarget(target.name, target.spec, rawArgs);
      if (!plan) continue;
      summarizePerFragment(plan, args.apply);
      plans.push({ kind: "per-fragment", target, updatedSpec: target.spec, plan });
    } else {
      const plan = await planTarget(target.name, target.spec, rawArgs);
      if (!plan) continue;
      summarize(plan, args.apply);
      plans.push({ kind: "managed", target, updatedSpec: target.spec, plan });
    }
  }

  const profile = await loadProfile(PATHS, profileName);
  await authorizeCommandWrites(`apply:${profileName}`, plans, { command: "apply", apply: args.apply });
  await assertPreviewDestinationsSeparated(plans, installed);

  for (const item of plans) await persistApplyPreview(item);
  invokeSkillsBridge(profile.skills ?? [], { apply: false, install: args.installSkills });
  console.log(`\nRendered previews saved to: ${PATHS.renderedDir}`);
  console.log("No files changed.");
  console.log("This legacy profile-switch preview cannot be applied. Create a Profile v1 manifest, then use `gentlesmith v1 preview` and its hash-bound `gentlesmith v1 apply` action for managed-block/prepend targets.");
}

async function resolveProfileAlias(input: string): Promise<string> {
  const candidates = input.startsWith("local-") ? [input] : [input, `local-${input}`];
  for (const candidate of candidates) {
    try {
      await loadProfile(PATHS, candidate);
      return candidate;
    } catch {
    }
  }

  console.error(`Profile not found: ${input}`);
  if (!input.startsWith("local-")) console.error(`Also tried: local-${input}`);
  process.exit(1);
}

function parseApplyArgs(args: string[]): ApplyArgs {
  return {
    profileName: readApplyProfileName(args),
    apply: args.includes("--apply"),
    installSkills: args.includes("--install-skills"),
    targetNames: readRepeatedFlag(args, "--target"),
  };
}

function readApplyProfileName(args: string[]): string | undefined {
  const explicit = readSingleFlag(args, "--profile");
  if (explicit) return explicit;
  return args.find((arg, idx) => {
    if (arg.startsWith("--")) return false;
    const prev = args[idx - 1];
    return prev !== "--target" && prev !== "--profile";
  });
}

function readRepeatedFlag(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1]) values.push(args[i + 1]);
  }
  return Array.from(new Set(values));
}

function readSingleFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  return args[idx + 1];
}

function resolveApplyTargets(enabledTargets: NamedTarget[], args: ApplyArgs): NamedTarget[] {
  if (args.targetNames.length === 0) {
    return enabledTargets;
  }

  const byName = new Map(enabledTargets.map((target) => [target.name, target]));
  const out: NamedTarget[] = [];
  for (const name of args.targetNames) {
    const target = byName.get(name);
    if (!target) {
      console.error(`Target not installed or disabled: ${name}`);
      console.error("Use `gentlesmith target list` to inspect available targets.");
      process.exit(1);
    }
    out.push(target);
  }
  return out;
}

function printUsage(): void {
  console.log(`gentlesmith — forge, review, and switch AI-agent profiles

Recommended flow:
  gentlesmith scan                            inspect local agent harness sources
  gentlesmith coach cleanup                   plan a safe harness cleanup
  gentlesmith coach cleanup --engine codex    ask an installed agent for a proposal
  gentlesmith coach assess                    interview + isolated harness assessment
  gentlesmith coach draft --from <assessment> --profile <name> --name <draft> --out <dir>
                                                create isolated profile + target previews
  gentlesmith coach migrate --from <draft> --target <name>
                                                preview one ownership-safe migration
  gentlesmith coach rollback --transaction <id> preview restoration from a migration backup
  gentlesmith engine configure                choose the agent/model used by assisted operations
  gentlesmith import [name]                   draft a neutral modular profile
  gentlesmith export --profile <draft>        review/share the profile package
  gentlesmith sync --target <target>          preview a target render

Primary:
  gentlesmith forge [name]       guided interview + reviewable profile draft
  gentlesmith export             review/share a profile package
  gentlesmith export --public    fail if the profile is not safe for public sharing
  retired target writer    preview profile switch (writes only with --apply)
  gentlesmith status [--json]    observe desired/live own-region state; read-only
  gentlesmith guide --check [--target <id>] [--json]
                                read-only: detect each target's case and print the exact next
                                command and what it will change (no TTY needed)
  gentlesmith guide [--profile <manifest.yaml>] [--target <installed-name>] [--details]
                                interactively review/apply one target; optional exact undo
                                requires an interactive terminal (exits 1 otherwise)
  gentlesmith scan               detect importable agent instruction sources
  gentlesmith audit [--agent <id>] [--json]
                                read-only: what each agent loads, from where, in what order,
                                who owns each block, estimated token cost, security findings
                                and duplicates; secret values print as [REDACTED:<kind>]
  gentlesmith coach cleanup      plan source/capability cleanup from scan
  gentlesmith coach cleanup --engines         list supported local engines
  gentlesmith coach assess       compare user intent against detected harness state
  gentlesmith coach draft        turn an assessment and existing profile into a reviewable draft
  gentlesmith coach migrate      preview/apply one reviewed migration with backup
  gentlesmith coach rollback     preview/apply a verified migration rollback
  gentlesmith engine status      show the configured assistant engine/model
  gentlesmith import [name]      create a draft from the safest scanned source
    --ownership-override <claim-id>@<sha256> --override-reason <reason>
                                explicit audited exception for generated sources
    --dry-run                   preview without a draft or audit receipt
    --force                     rejected; does not bypass import ownership
  gentlesmith browse             guided cockpit for forge/review/export

Advanced:
  gentlesmith adopt --target <name> [--out <draft-dir>] [--json]
                                draft a verbatim profile from the hand-written destination
                                and preview wrapping it in place (v1 apply/undo continue)
  gentlesmith v1 preview --profile <manifest> --target <name> --json
  gentlesmith v1 apply --profile <manifest> --target <name> --preview-hash <hash> --apply [--json]
  gentlesmith v1 recover --target <name> --apply
  gentlesmith v1 undo <name> --transaction <hash> [--expect-undo-sha <hash> --apply] [--json]
  gentlesmith target adopt <name>
                                preview registration of an existing target definition
                                (does not touch the destination file; see "adopt" above)
    --confirm-preview-hash <sha256> --apply
                                record only this exact reviewed definition
  gentlesmith target adopt-rollback <name> --confirm-preview-hash <sha256> [--apply]
                                preview/restore prior registration, not target YAML
  gentlesmith forge --blank      blank canvas profile draft
  gentlesmith forge --custom     choose preset/fragments before handoff
  gentlesmith forge --quick      skip interview for scripts/power users
  gentlesmith forge --from-agents AGENTS.md  modularize existing agent instructions
  gentlesmith patch              create a profile patch bundle
  gentlesmith sync (read-only)     render current low-level target bindings
  gentlesmith v1 ...             experimental profile v1 compare/inspect/render tools
  gentlesmith target ...         manage installed target definitions
  gentlesmith skills ...         discover/list/reference/install skills explicitly
  gentlesmith init               deterministic runtime bootstrap
  gentlesmith update             update a git-clone install
  gentlesmith --version [--json] print installed version or bounded package/entrypoint identity
`);
}

async function printVersion(json = false): Promise<void> {
  const raw = await readFile(join(PACKAGE_ROOT, "package.json"), "utf8");
  const pkg = JSON.parse(raw) as { name?: unknown; version?: unknown };
  const version = typeof pkg.version === "string" ? pkg.version : "unknown";
  if (!json) {
    console.log(version);
    return;
  }
  const entrypoint = await realpath(import.meta.path);
  console.log(JSON.stringify({
    name: typeof pkg.name === "string" ? pkg.name : "unknown",
    version,
    packageRoot: await realpath(PACKAGE_ROOT),
    entrypoint,
    entrypointSha256: createHash("sha256").update(await readFile(entrypoint)).digest("hex"),
    sourceRevision: "unknown",
  }, null, 2));
}

/** The guide shares these exact CLI planning/authority/transaction bodies. */
export function createGuideOperations(): GuideOperations {
  return {
    targets: async () => (await listInstalledTargets(PATHS)).map(target => ({ name: target.name,
      enabled: target.spec.enabled === true, mode: target.spec.mode })),
    validateProfile: async profile => { await loadProfileManifest(resolveUserPath(profile)); },
    registered: async name => (await readTargetRegistration(PATHS.runtimeHome, name)) !== null,
    adoptionPreview: name => previewTargetAdoption(PATHS.runtimeHome, name),
    adopt: (name, hash) => applyTargetAdoption(PATHS.runtimeHome, name, hash),
    preview: (profile, name) => runProfileV1Preview(["--profile", profile, "--target", name], true),
    apply: (profile, name, hash) => runProfileV1Apply(["--profile", profile, "--target", name, "--preview-hash", hash, "--apply"], true),
    status: () => observeDeploymentStatus(PATHS),
    undo: (name, transaction, apply, hash) => runProfileV1Undo([name, "--transaction", transaction,
      ...(apply ? ["--apply", "--expect-undo-sha", hash!] : [])], true),
  };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);

  if (command === "guide" && rest.includes("--check")) {
    const { runGuideCheck } = await import("./guide");
    const { checkGuideTargets } = await import("../src/application/guide-check");
    await runGuideCheck(rest, target => checkGuideTargets(PATHS, { target }, {
      home: process.env.HOME ?? homedir(),
      observeGentleAi: createGentleAiVersionObserver({ path: process.env.PATH ?? "", cwd: process.cwd() }),
      supportedGentleAiVersions: SUPPORTED_GENTLE_AI_VERSIONS, fileScopedGentleAiVersions: FILE_SCOPED_GENTLE_AI_VERSIONS,
    }));
    return;
  }
  if (command === "guide") {
    const { runGuide } = await import("./guide");
    const exitCode = await runGuide(rest, createGuideOperations());
    if (exitCode !== undefined) process.exitCode = exitCode;
    return;
  }

  if (!command) {
    const { runBrowse } = await import("./browse");
    await runBrowse();
    return;
  }
  if (command === "help" || command === "--help" || command === "-h") {
    printUsage();
    return;
  }
  if (command === "version" || command === "--version" || command === "-v") {
    await printVersion(rest.includes("--json"));
    return;
  }
  if (command === "init") {
    const { runWizard } = await import("./init");
    await runWizard();
    return;
  }
  if (command === "forge") {
    const { runForge } = await import("./forge");
    await runForge(rest);
    return;
  }
  if (command === "apply") {
    await runApply(rest);
    return;
  }
  if (command === "patch") {
    const { runPatch } = await import("./patch");
    await runPatch(rest);
    return;
  }
  if (command === "status") {
    const { runStatus } = await import("./status");
    await runStatus(rest);
    return;
  }
  if (command === "scan") {
    const { runScan } = await import("./scan");
    await runScan(rest);
    return;
  }
  if (command === "audit") {
    const { runAudit } = await import("./audit");
    await runAudit(rest);
    return;
  }
  if (command === "coach") {
    const { runCoach } = await import("./coach");
    await runCoach(rest);
    return;
  }
  if (command === "engine") {
    const { runEngine } = await import("./engine");
    await runEngine(rest);
    return;
  }
  if (command === "import") {
    const { runImport } = await import("./import");
    await runImport(rest);
    return;
  }
  if (command === "preset") {
    const { runPreset } = await import("./add");
    await runPreset(rest);
    return;
  }
  if (command === "skills") {
    const { runSkills } = await import("./skills");
    await runSkills(rest);
    return;
  }
  if (command === "browse") {
    const { runBrowse } = await import("./browse");
    await runBrowse();
    return;
  }
  if (command === "update") {
    runUpdate();
    return;
  }
  if (command === "target") {
    await runTarget(rest);
    return;
  }
  if (command === "sync") {
    await runSync(rest);
    return;
  }
  if (command === "export") {
    const { runExport } = await import("./export");
    await runExport(rest);
    return;
  }
  if (command === "adopt") {
    const { runAdopt } = await import("./adopt");
    await runAdopt(rest, { preview: (profile, name) => runProfileV1Preview(["--profile", profile, "--target", name], true) });
    return;
  }
  if (command === "v1") {
    if (rest[0] === "undo") {
      await runProfileV1Undo(rest.slice(1));
      return;
    }
    if (rest[0] === "preview") {
      await runProfileV1Preview(rest.slice(1));
      return;
    }
    if (rest[0] === "apply") {
      await runProfileV1Apply(rest.slice(1));
      return;
    }
    if (rest[0] === "recover") {
      await runProfileV1Recover(rest.slice(1));
      return;
    }
    const { runProfileV1Command } = await import("./profile-v1");
    process.stdout.write(await runProfileV1Command(rest));
    return;
  }

  console.error(`Unknown command: ${command}`);
  printUsage();
  process.exit(1);
}

if (import.meta.main) main().catch((err) => {
  console.error("ERROR:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});

function rejectOwnershipOverride(args: string[]): void {
  const forbidden = ["--ownership-override", "--override-reason"];
  if (args.some((arg) => forbidden.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))) {
    throw new Error("--ownership-override/--override-reason cannot bypass sync/apply ownership; only import supports an audited override.");
  }
}

async function assertPreviewDestinationsSeparated(
  plans: readonly { target: NamedTarget }[],
  installedTargets: readonly NamedTarget[],
): Promise<void> {
  const identityFor = createCommandIdentityFactory();
  const destinations = await Promise.all(installedTargets.map(async (target) => ({
    target,
    identity: await inspectFilesystemIdentity(identityFor(target.spec.destination)),
  })));
  for (const { target } of plans) {
    const previewPath = join(PATHS.renderedDir, `${target.name}.md`);
    const preview = await inspectFilesystemIdentity(identityFor(previewPath));
    if (preview.blocked) {
      throw new Error(`preview destination collision: unsafe preview path for ${target.name} (${preview.diagnostics.filter(({ severity }) => severity === "block").map(({ code }) => code).join(", ")}).`);
    }
    for (const destination of destinations) {
      const sharedResource = preview.resourceKeys.some((key) => destination.identity.resourceKeys.includes(key));
      const underFragmentDestination = destination.target.spec.mode === "per-fragment"
        && isWithinDirectory(destination.identity.comparisonPath, preview.comparisonPath);
      if (sharedResource || underFragmentDestination) {
        throw new Error(`preview destination collision: ${previewPath} aliases installed target ${destination.target.name} destination ${destination.target.spec.destination}.`);
      }
    }
  }
}

function isWithinDirectory(directory: string, path: string): boolean {
  const suffix = relative(directory, path);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

function createCommandIdentityFactory(): CommandIdentityFactory {
  const home = process.env.HOME ?? homedir();
  const cwd = process.cwd();
  const memo = new Map<string, FilesystemIdentityInput>();
  return (path: string) => {
    const absolute = resolveUserPath(path);
    const key = `${absolute}\0${path}`;
    const existing = memo.get(key);
    if (existing) return existing;
    const input = { lexicalPath: path, home, cwd, caseMode: "unknown" as const };
    memo.set(key, input);
    return input;
  };
}

type CommandIdentityFactory = (path: string) => FilesystemIdentityInput;

async function authorizeCommandWrites(
  operationId: string,
  items: readonly OwnershipPlanItem[],
  options: CommandOwnershipOptions,
) {
  const identityFor = createCommandIdentityFactory();
  const plan = buildCommandOwnershipPlan(operationId, items, options, identityFor);
  const synapticCarrierInputs = plan.evidence.filter(({ kind }) => kind === "managed").map(({ identityInput }) => identityInput);
  const [gentleAiProvider, synapticProvider] = createLocalManagerOwnershipEvidenceProviders({
    home: process.env.HOME ?? homedir(),
    carriers: canonicalLocalManagerCarriers(identityFor),
    gentleAiVersionObserver: createGentleAiVersionObserver({
      path: process.env.PATH ?? "",
      cwd: process.cwd(),
    }),
    supportedGentleAiVersions: SUPPORTED_GENTLE_AI_VERSIONS, fileScopedGentleAiVersions: FILE_SCOPED_GENTLE_AI_VERSIONS,
    synapticCarrierInputs,
  });
  const provider = localEvidenceProvider(plan.evidence);
  const ports = {
    filesystem: { inspect: inspectFilesystemIdentity, revalidate: revalidateFilesystemIdentity },
    evidenceProviders: [gentleAiProvider, synapticProvider, provider],
  };
  const result = await prepareOwnershipPreflight(plan, ports);
  const emittedWarnings = new Set<string>();
  for (const diagnostic of result.diagnostics.filter(({ severity }) => severity === "warning")) {
    const key = `${diagnostic.code}\0${diagnostic.source}\0${diagnostic.subject}`;
    if (emittedWarnings.has(key)) continue;
    emittedWarnings.add(key);
    console.warn(`  WARNING: ownership preflight: ${diagnostic.code} (${diagnostic.source}: ${diagnostic.subject})`);
  }
  if (!result.prepared) {
    const blocks = result.diagnostics.filter(({ severity }) => severity === "block");
    throw new Error(`ownership preflight blocked: ${blocks.map((item) => item.code).join(", ")}`);
  }
  const final = await revalidateOwnershipPreflight(result.prepared, ports);
  if (!final.valid) {
    throw new Error(`ownership preflight drifted before write: ${final.diagnostics.map((item) => item.code).join(", ")}`);
  }
}

function localEvidenceProvider(subjects: readonly LocalEvidenceSubject[]): OwnershipEvidenceProvider {
  const collect = async (): Promise<OwnershipEvidenceBatch> => {
    const unique = [...new Map(subjects.map((subject) => [`${subject.path}\0${subject.kind}`, subject])).values()];
    const claims: OwnershipClaim[] = [];
    const sources = new Map<string, OwnershipSourceSnapshot>();
    const diagnostics: OwnershipEvidenceDiagnostic[] = [];
    for (const subject of unique) {
      const current = await stableLocalFile(subject);
      if (current.kind === "missing") continue;
      if (current.kind === "invalid") {
        diagnostics.push({ code: current.code, severity: "block", providerId: "destination-local", sourcePath: subject.path });
        continue;
      }
      const { bytes, content, resourceId, source } = current;
      sources.set(subject.path, {
        path: subject.path,
        sha256: source.sha256,
        identityKey: source.identityKey,
      });
      if (subject.kind === "fragment" || subject.kind === "exclusive") {
        claims.push({
          claimId: `local-file:${subject.path}`,
          ownerId: subject.kind === "fragment" && hasStructuralGentlesmithFragmentMarker(content)
            ? "gentlesmith"
            : "external:local-file",
          resourceId, ancestorResourceIds: [], mode: "whole-file",
        });
      } else if (subject.kind === "managed") {
        const inspection = inspectManagedRegions(content);
        if (inspection.classification === "malformed") {
          diagnostics.push({ code: "malformed-local-regions", severity: "block", providerId: "destination-local", sourcePath: subject.path });
        }
        for (const span of inspection.spans) claims.push({
          claimId: `local-region:${subject.path}:${span.id}`,
          ownerId: span.owner,
          resourceId, ancestorResourceIds: [], mode: "managed-region", regionId: span.id,
        });
      }
    }
    return {
      providerId: "destination-local",
      providerVersion: "1",
      observedAt: "1970-01-01T00:00:00.000Z",
      state: diagnostics.length > 0 ? "malformed" : "verified",
      claims: claims.sort((a, b) => a.claimId.localeCompare(b.claimId)),
      portableClaims: [],
      sources: [...sources.values()].sort((a, b) => a.path.localeCompare(b.path)),
      diagnostics,
    };
  };
  return { providerId: "destination-local", collect, revalidate: collect };
}

function hasStructuralGentlesmithFragmentMarker(content: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([^\r\n]*)(?:\r?\n|$)/.exec(content);
  if (!match) return false;
  try {
    const frontmatter = parseYAML(match[1]);
    if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) return false;
  } catch {
    return false;
  }
  return /^<!-- gentle-ai-overlay:gentlesmith fragment=[^<>\r\n]+ -->$/.test(match[2]);
}

async function stableLocalFile(subject: LocalEvidenceSubject): Promise<StableLocalFile> {
  let before: Stats;
  try {
    before = await lstat(subject.path);
  } catch (error) {
    return isMissing(error) ? { kind: "missing" } : { kind: "invalid", code: "local-file-unreadable" };
  }
  if (!before.isFile()) return { kind: "invalid", code: "local-file-not-regular" };
  let bytes: Buffer;
  let after: Stats;
  try {
    bytes = await readFile(subject.path);
    after = await lstat(subject.path);
  } catch {
    return { kind: "invalid", code: "local-file-unreadable" };
  }
  if (!after.isFile()) return { kind: "invalid", code: "local-file-not-regular" };
  if (!sameFile(before, after)) return { kind: "invalid", code: "local-file-drift" };
  const identity = await inspectFilesystemIdentity(subject.identityInput);
  const resourceId = primaryFilesystemResourceKey(identity.resourceKeys);
  if (!resourceId || identity.blocked) return { kind: "invalid", code: "local-file-identity-unverifiable" };
  const snapshotInode = `inode:${after.dev}:${after.ino}`;
  if (identity.inodeKey !== snapshotInode) return { kind: "invalid", code: "local-file-identity-mismatch" };
  return {
    kind: "ok",
    bytes,
    content: bytes.toString("utf8"),
    resourceId,
    source: {
      path: subject.path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      identityKey: resourceId,
    },
  };
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.nlink === right.nlink
    && left.uid === right.uid && left.gid === right.gid && left.mode === right.mode
    && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function isMissing(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}

type StableLocalFile =
  | { kind: "ok"; bytes: Buffer; content: string; resourceId: string; source: OwnershipSourceSnapshot }
  | { kind: "missing" }
  | { kind: "invalid"; code: string };

type LocalEvidenceSubject = {
  path: string;
  identityInput: FilesystemIdentityInput;
  kind: "managed" | "fragment" | "exclusive" | "source";
};

/** A carrier that is the reviewed destination link is observed at the file it resolved to,
 * which is the file gentle-ai's regions live in and the one this operation writes. */
function canonicalLocalManagerCarriers(identityFor: CommandIdentityFactory, link?: Pick<DestinationLink, "path" | "resolved">) {
  const home = process.env.HOME ?? homedir();
  const at = (relativePath: string) => link && join(home, relativePath) === link.path
    ? identityFor(link.resolved) : identityFor(`$HOME/${relativePath}`);
  const gemini = at(".gemini/GEMINI.md");
  return [
    { targetId: "codex" as const, identityInput: at(".codex/AGENTS.md") },
    { targetId: "claude-code" as const, identityInput: at(".claude/CLAUDE.md") },
    { targetId: "gemini-cli" as const, identityInput: gemini },
    { targetId: "antigravity" as const, identityInput: gemini },
  ];
}

function buildCommandOwnershipPlan(
  operationId: string,
  items: readonly OwnershipPlanItem[],
  options: CommandOwnershipOptions,
  identityFor: CommandIdentityFactory,
) {
  const claims: OwnershipPreflightClaim<FilesystemIdentityInput>[] = [];
  const evidence: LocalEvidenceSubject[] = [];
  const add = (path: string, claim: OwnershipClaim, kind: LocalEvidenceSubject["kind"] = "source") => {
    const identityInput = identityFor(path);
    claims.push({ claim, identityInput });
    evidence.push({ path: resolveUserPath(path), identityInput, kind });
  };
  const base = (
    claimId: string,
    mode: OwnershipClaim["mode"],
    selector?: string,
  ): OwnershipClaim => ({
    claimId, ownerId: "gentlesmith", resourceId: "pending", ancestorResourceIds: [], mode,
    ...(mode === "managed-region" ? { regionId: "gentlesmith:document" } : {}),
    ...(mode === "config-entry" ? { selector: selector ?? claimId } : {}),
    ...(mode === "directory-subtree" ? { exactChildResourceIds: [], existingChildResourceIds: [] } : {}),
  } as OwnershipClaim);

  for (const item of items) {
    const prefix = `${operationId}:${item.target.name}`;
    const targetIdentity = identityFor(item.target.path);
    evidence.push({ path: resolveUserPath(item.target.path), identityInput: targetIdentity, kind: "source" });
    if (options.apply) {
      if (item.kind === "managed") {
        if (item.plan.changeType !== "noop") {
          add(item.plan.destinationResolved, base(`${prefix}:destination`, "managed-region"), "managed");
        }
      } else if (item.kind === "per-fragment") {
        for (const op of item.plan.operations) {
          add(op.path, base(`${prefix}:fragment:${op.kind}:${basename(op.path)}`, "whole-file"), "fragment");
        }
      } else {
        for (const mutation of item.plan.selectorMutations) {
          add(
            item.plan.configPath,
            base(`${prefix}:selector:${mutation.operation}:${mutation.selector}`, "config-entry", mutation.selector),
          );
        }
        if (item.plan.changeType !== "noop") {
          add(item.plan.temporaryPath, base(`${prefix}:temporary-file`, "whole-file"), "exclusive");
        }
      }
    }

    const writesPreview = options.command === "v1" ? false : options.command === "sync"
      ? !isNoopPlan(item)
      : !options.apply || item.kind !== "per-fragment";
    if (writesPreview) {
      add(join(PATHS.renderedDir, `${item.target.name}.md`), base(`${prefix}:preview`, "whole-file"));
    }
    if ((options.command === "apply" || options.command === "v1") && options.apply) {
      add(item.target.path, base(`${prefix}:installed-target`, "whole-file"));
    }
  }
  return { operationId, claims, evidence };
}

function isNoopPlan(item: OwnershipPlanItem): boolean {
  if (item.kind === "managed") return item.plan.changeType === "noop";
  if (item.kind === "per-fragment") return item.plan.operations.length === 0;
  return item.plan.changeType === "noop";
}

type OwnershipPlanItem = SyncPlan | ApplyPlan;

type SyncPlan =
  | { kind: "managed"; target: NamedTarget; plan: RenderPlan }
  | { kind: "per-fragment"; target: NamedTarget; plan: PerFragmentPlan }
  | { kind: "opencode"; target: NamedTarget; plan: Awaited<ReturnType<typeof planOpenCodeProfiles>> };

type CommandOwnershipOptions = {
  command: "sync" | "apply" | "v1";
  apply: boolean;
};

function assertValidManagedDocument(inspection: ManagedInspection, context: string): void {
  if (inspection.classification !== "malformed") return;
  const details = inspection.diagnostics
    .map(({ code, line, column }) => `${code} at ${line}:${column}`)
    .join(", ");
  throw new Error(`${context} contains malformed managed regions: ${details}`);
}

function rejectInlineSkillInstall(apply: boolean, installSkills: boolean): void {
  if (apply && installSkills) {
    throw new Error("sync/apply cannot install skills while writing; use `gentlesmith skills install` separately.");
  }
}

async function persistSyncPreview(item: SyncPlan): Promise<void> {
  if (isNoopSyncPlan(item)) return;
  if (item.kind === "managed") {
    await persistRendered(item.plan);
  } else if (item.kind === "per-fragment") {
    await persistPerFragmentPreview(item.plan);
  } else {
    await writeRuntimeFile(join(PATHS.renderedDir, `${item.target.name}.md`), item.plan.finalContent);
  }
}

function isNoopSyncPlan(item: SyncPlan): boolean {
  if (item.kind === "managed") return item.plan.changeType === "noop";
  if (item.kind === "per-fragment") return item.plan.operations.length === 0;
  return item.plan.changeType === "noop";
}

async function runProfileV1Undo(args: string[], silent = false) {
  const usage = "Usage: gentlesmith v1 undo <target> --transaction <original-preview-hash> [--apply --expect-undo-sha <undo-hash>] [--json]";
  const name = args[0];
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (!["--transaction", "--expect-undo-sha", "--apply", "--json"].includes(flag) || seen.has(flag)) throw new Error(usage);
    seen.add(flag);
    if (["--transaction", "--expect-undo-sha"].includes(flag) && (!args[++i] || args[i]!.startsWith("--"))) throw new Error(usage);
  }
  const transactionHash = readSingleFlag(args, "--transaction"), expectedUndoHash = readSingleFlag(args, "--expect-undo-sha");
  if (!name || !transactionHash || (!seen.has("--apply") && expectedUndoHash)) throw new Error(usage);
  let view: GuideView | undefined;
  const report = await undoCompletedProfileV1Transaction({ runtimeHome: PATHS.runtimeHome, targetName: name,
    transactionHash, apply: seen.has("--apply"), expectedUndoHash,
    validateScope: async resources => {
      profileV1UndoScope(resources);
      if (silent) {
        const region = (bytes: Buffer) => {
          const own = inspectManagedRegionBytes(bytes).spans.find(span => span.owner === "gentlesmith");
          return own ? reviewBytes(bytes.subarray(own.range.utf8Start, own.range.utf8End)) : "";
        };
        view = { bindingBefore: reviewBytes(resources.target.bytes), bindingAfter: reviewBytes(resources.targetBefore.bytes),
          controlledBefore: region(resources.destination.bytes), controlledAfter: region(resources.destinationBefore.bytes),
          destination: resources.destination.path, restoreDestination: resources.destinationBefore.exists ? "bytes" : "absent" };
      }
    }, authorize: async resources => {
      const authority = await profileV1UndoAuthority(resources);
      if (silent && view) {
        const before = guideInstructionBody(resources.destination.bytes), after = guideInstructionBody(resources.destinationBefore.bytes);
        view.display = { ...authority.displayPaths, agent: profileV1UndoScope(resources).agent,
          instructionsBefore: before, instructionsAfter: after,
          requiresExactReview: before === undefined || after === undefined
            || !Buffer.from(resources.targetBefore.bytes.toString("utf8")).equals(resources.targetBefore.bytes) };
      }
      return authority;
    } });
  const nextAction = report.status === "preview"
    ? `gentlesmith v1 undo ${quotePosixShellArg(name)} --transaction ${quotePosixShellArg(transactionHash)} --apply --expect-undo-sha ${quotePosixShellArg(report.undoHash)}`
    : "Exact completed undo verified. Original backups and undo evidence are retained.";
  const { receiptPath, ...undo } = report;
  if (silent) return { ...undo, view };
  if (seen.has("--json")) console.log(JSON.stringify({
    ...undo, nextAction,
    ...(report.status === "preview" ? { nextActionJson: `${nextAction} --json` } : {}),
    ...(seen.has("--apply") && receiptPath ? { receiptPath } : {}),
  }, null, 2));
  else {
    console.log(`Profile v1 undo ${report.status}: ${name}`);
    console.log(`Transaction: ${transactionHash}\nUndo hash: ${report.undoHash}\nDestination: ${report.destination}`);
    for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    for (const later of report.undoneSince) {
      console.log(`Warning: later transaction ${later.transaction} was undone at ${later.undoneAt}; this undo restores the state from before ${transactionHash}.`);
    }
    console.log(`Restore destination: ${report.restoreDestination}\n${nextAction}`);
  }
  return { ...report, view };
}

function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

// Display-only extraction from the same inspected bytes, never semantic interpretation.
function guideInstructionBody(bytes: Buffer): string | undefined {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) return undefined;
  const inspection = inspectManagedRegionBytes(bytes);
  if (inspection.diagnostics.length) return undefined;
  const own = inspection.spans.filter(span => span.owner === "gentlesmith");
  if (own.length === 0) return "";
  if (own.length !== 1) return undefined;
  const span = own[0]!;
  const inner = bytes.subarray(span.open.range.utf8End, span.close.range.utf8Start).toString("utf8");
  // Remove only the canonical renderer's two fixed separators, proved by a
  // byte-for-byte wrapper round trip. Additional user whitespace stays intact.
  if (inner.startsWith("\n\n") && inner.endsWith("\n\n") && inner.length >= 4) {
    const body = inner.slice(2, -2);
    if (wrapManagedBlock(body) === bytes.subarray(span.range.utf8Start, span.range.utf8End).toString("utf8")) return body;
  }
  return inner;
}

async function profileV1UndoAuthority(resources: ProfileV1UndoResources) {
  const spec = profileV1UndoScope(resources);
  const identityFor = createCommandIdentityFactory();
  const identity = await inspectFilesystemIdentity(identityFor(resources.destination.path));
  const link = resources.originalIntent.destinationLink;
  const carriers = canonicalLocalManagerCarriers(identityFor, link && { path: link.path, resolved: resources.destination.path });
  const managers = createLocalManagerOwnershipEvidenceProviders({
    home: process.env.HOME ?? homedir(), carriers,
    gentleAiVersionObserver: createGentleAiVersionObserver({ path: process.env.PATH ?? "", cwd: process.cwd() }),
    supportedGentleAiVersions: SUPPORTED_GENTLE_AI_VERSIONS, fileScopedGentleAiVersions: FILE_SCOPED_GENTLE_AI_VERSIONS, synapticCarrierInputs: [identityFor(resources.destination.path)],
    observedAt: "1970-01-01T00:00:00.000Z",
  });
  const providers = managers.map((provider): OwnershipEvidenceProvider => {
    const normalize = (batch: OwnershipEvidenceBatch): OwnershipEvidenceBatch => ({ ...batch,
      claims: batch.claims.map(claim => ({ ...claim, ownerId: `observed-external:${provider.providerId}` })) });
    return { providerId: provider.providerId, collect: async () => normalize(await provider.collect()),
      revalidate: async previous => normalize(await provider.revalidate(previous)) };
  });
  const ports = { filesystem: { inspect: inspectFilesystemIdentity, revalidate: revalidateFilesystemIdentity }, evidenceProviders: providers };
  const preflight = await prepareOwnershipPreflight({ operationId: `v1-undo:${resources.originalIntent.target}`, claims: [
    { identityInput: identityFor(resources.target.path), claim: { claimId: "undo:profile-scalar", ownerId: "gentlesmith", resourceId: "pending", ancestorResourceIds: [], mode: "config-entry", selector: "profile" } },
    { identityInput: identityFor(resources.destination.path), claim: { claimId: "undo:own-splice-inverse", ownerId: "gentlesmith", resourceId: "pending", ancestorResourceIds: [], mode: "managed-region", regionId: "gentlesmith:document" } },
  ] }, ports);
  if (!preflight.prepared) throw new Error(`Profile v1 undo ownership blocked: ${preflight.diagnostics.filter(d => d.severity === "block").map(d => d.code).join(", ")}`);
  const evidence = scopeManagerEvidenceToWrite(preflight.prepared.evidence,
    await Promise.all([resources.target.path, resources.destination.path].map(path => inspectFilesystemIdentity(identityFor(path)))),
    await Promise.all(carriers.map(({ identityInput }) => inspectFilesystemIdentity(identityInput))));
  // Prove the selected forward change from its verified backup and current exact
  // applied bytes. Its inverse restores foreign bytes; it is not whole-file authority.
  const final = Buffer.from(resources.originalIntent.finalContent);
  const own = inspectManagedRegionBytes(final).spans.filter(span => span.owner === "gentlesmith");
  if (own.length !== 1 || !resources.destination.bytes.equals(final)) throw new Error("Completed undo is not the exact applied own-region change.");
  const span = own[0]!;
  const block = final.subarray(span.range.utf8Start, span.range.utf8End);
  const proof = proveWriteFootprint({ phase: "preview", identity, source: resources.destinationBefore.bytes,
    final, evidence, intent: { kind: "own-managed-splice",
      placement: spec.mode === "prepend" ? "prepend" : "append", block } });
  let forwardProof: unknown = proof.status === "allow" ? proof.proof : undefined;
  if (proof.status !== "allow") {
    // An adopted span is not a plain splice; only its exact composed forward
    // footprint may stand in, otherwise the original refusal is reported.
    const adopted = inspectManagedRegionBytes(resources.destinationBefore.bytes).spans.some(own => own.owner === "gentlesmith")
      ? undefined
      : proveAdoptionFootprint({ identity, source: resources.destinationBefore.bytes, final, block, evidence });
    if (adopted?.status !== "allow") throw new Error(`Profile v1 inverse footprint blocked: ${proof.reason}`);
    forwardProof = adopted.proofs;
  }
  const destinationPrepared = { ...preflight.prepared, identitySnapshots: [identity] };
  const authority = { kind: "exact-own-transaction-inverse", forwardProof,
    evidence: evidence.map(({ observedAt, ...batch }) => batch) };
  return { hash: createHash("sha256").update(JSON.stringify(authority)).digest("hex"),
    displayPaths: { bindingPath: preflight.prepared.identitySnapshots[0]!.canonicalPath, destinationPath: identity.canonicalPath },
    validateDestination: async () => {
      const result = await revalidateOwnershipPreflight(destinationPrepared, ports);
      if (!result.valid) throw new Error("Profile v1 undo destination ownership evidence drifted before write.");
    } };
}

function profileV1UndoScope(resources: ProfileV1UndoResources): TargetSpec {
  // A linked destination was written at the file it resolved to; the target names the link.
  const configuredDestination = resources.originalIntent.destinationLink?.path ?? resources.destination.path;
  const spec = parseYAML(resources.targetBefore.bytes.toString()) as TargetSpec;
  const before = parseDocument(resources.targetBefore.bytes.toString());
  const applied = parseDocument(resources.originalIntent.binding);
  const appliedProfile = applied.get("profile");
  if (!spec || before.errors.length || applied.errors.length || !isMap(before.contents) || !isMap(applied.contents)
    || spec.enabled !== true || !["managed-block", "prepend"].includes(spec.mode)
    || typeof spec.destination !== "string" || resolveUserPath(spec.destination) !== configuredDestination
    || typeof spec.profile !== "string" || typeof appliedProfile !== "string"
    || (resources.targetBefore.bytes.toString() !== resources.originalIntent.binding
      && !exactProfileScalarEdit(resources.targetBefore.bytes.toString(), resources.originalIntent.binding, spec.profile, appliedProfile))) {
    throw new Error("Unsupported or non-scalar completed Profile v1 undo target.");
  }
  const home = process.env.HOME ?? homedir();
  const recognized: Record<string, string[]> = {
    codex: [join(home, ".codex", "AGENTS.md"), join(home, ".codex", "agents.md"), join(process.cwd(), "AGENTS.md")],
    claude: [join(home, ".claude", "CLAUDE.md"), join(home, ".claude", "AGENTS.md"), join(process.cwd(), "CLAUDE.md")],
    gemini: [join(home, ".gemini", "GEMINI.md"), join(home, ".gemini", "AGENTS.md"), join(process.cwd(), "GEMINI.md")],
    antigravity: [join(home, ".gemini", "GEMINI.md")],
    agents: [join(home, "AGENTS.md"), join(process.cwd(), "AGENTS.md")],
    opencode: [join(home, ".config", "opencode", "AGENTS.md")],
  };
  // Directory aliases may name the same workspace. Do not resolve the leaf:
  // a recognized filename symlink must not authorize an unrelated destination.
  const destinationDirectory = realpathSync(dirname(configuredDestination));
  const recognizedDestination = recognized[spec.agent]?.some(path => {
    if (basename(path) !== basename(configuredDestination)) return false;
    try { return realpathSync(dirname(path)) === destinationDirectory; }
    catch { return false; }
  });
  if (!recognizedDestination) throw new Error("Completed undo destination is not a recognized instruction path for this adapter.");
  return spec;
}

function reviewBytes(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  return Buffer.from(text).equals(bytes) ? text : `Non-UTF-8 bytes (base64): ${bytes.toString("base64")}`;
}

async function runProfileV1Recover(args: string[]): Promise<void> {
  validateProfileV1Options(args, ["--target"], ["--apply", "--json"]);
  const targetName = readSingleFlag(args, "--target");
  if (!args.includes("--apply") || !targetName || args.includes("--force")) {
    throw new Error("Usage: gentlesmith v1 recover --target <installed-target> --apply [--json]");
  }
  const recovered = await recoverProfileV1Transaction(PATHS.runtimeHome, targetName);
  if (args.includes("--json")) console.log(JSON.stringify({ status: "recovered", ...recovered }, null, 2));
  else console.log(`Recovered Profile v1 target ${targetName}; preview again before applying.`);
}

function profileV1ApplyHandoff(target: string, hash: string) {
  return {
    receiptPath: join(PATHS.runtimeHome, "transactions", "profile-v1", "completed", `${target}-${hash}`, "applied.json"),
    undoPreviewAction: `gentlesmith v1 undo ${quotePosixShellArg(target)} --transaction ${quotePosixShellArg(hash)} --json`,
  };
}

async function runProfileV1Apply(args: string[], silent = false) {
  if (!args.includes("--apply") || args.includes("--force")) {
    throw new Error("Profile v1 apply requires explicit --apply and does not accept --force.");
  }
  validateProfileV1Options(args, ["--profile","--target","--preview-hash"], ["--apply","--json"]);
  const profileInput = readSingleFlag(args, "--profile");
  const targetName = readSingleFlag(args, "--target");
  const expectedHash = readSingleFlag(args, "--preview-hash");
  if (!profileInput || !targetName || !expectedHash || !/^[a-f0-9]{64}$/.test(expectedHash)) {
    throw new Error("Usage: gentlesmith v1 apply --profile <manifest.yaml> --target <installed-target> --preview-hash <sha256> --apply [--json]");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(targetName)) throw new Error(`Invalid target name: ${targetName}`);
  const profilePath = resolveUserPath(profileInput);
  if (!profilePath.endsWith(".yaml")) throw new Error("Profile v1 apply requires a .yaml manifest.");
  if (await replayProfileV1Transaction(PATHS.runtimeHome, targetName, expectedHash, profilePath)) {
    const report = {status: "unchanged", target: targetName, previewHash: expectedHash};
    if (!silent) {
      if (args.includes("--json")) console.log(JSON.stringify({ ...report, ...profileV1ApplyHandoff(targetName, expectedHash) }, null, 2));
      else console.log(`Profile v1 unchanged: ${targetName} (matching applied receipt)`);
    }
    return report;
  }
  await refuseDestinationLinkDrift(targetName, expectedHash);
  const profile = await loadProfileManifest(profilePath);
  const installed = await loadInstalledTarget(PATHS, targetName);
  if (!installed) throw new Error(`Target not installed: ${targetName}`);
  if (installed.spec.enabled !== true) throw new Error(`Target is disabled or lacks an explicit enabled: true binding: ${targetName}`);
  if (installed.spec.mode !== "managed-block" && installed.spec.mode !== "prepend") throw new Error(`Profile v1 apply does not support target mode ${installed.spec.mode}.`);
  const candidate = { ...installed.spec, profile: profilePath };
  const collisionKey = destinationCollisionKey(candidate);
  const colliding = (await listInstalledTargets(PATHS))
    .filter((target) => target.name !== targetName && target.spec.enabled !== false)
    .filter((target) => collisionKey !== null && destinationCollisionKey(target.spec) === collisionKey)
    .map((target) => target.name);
  if (colliding.length > 0) throw new Error(`Destination is also used by enabled target(s): ${colliding.join(", ")}`);
  const plan = await planTarget(targetName, candidate, []);
  if (!plan) throw new Error("Target was skipped by repository safety check.");
  const link = await resolveDestinationLink(plan.destinationResolved);
  const destinationPath = link?.resolved ?? plan.destinationResolved;
  const sourcePaths = [profilePath, ...profile.artifacts.map((artifact) => resolve(dirname(profilePath), artifact.ref))];
  const sources = await Promise.all(sourcePaths.map((path) => snapshotRegular(path)));
  const targetSnapshot = await snapshotRegular(installed.path);
  const destinationSnapshot = await snapshotRegular(destinationPath, true);
  await assertProfileV1ResourceSeparation(targetSnapshot, destinationSnapshot, sources);
  const binding = renderProfileV1Binding(targetSnapshot.bytes, profilePath);
  assertLegacyRegionAdoption(targetName, installed.spec.profile, profilePath, profile.adoption, plan, destinationSnapshot.bytes);
  const authority = await profileV1Authority(installed, candidate, plan, targetSnapshot, destinationSnapshot, binding, link);
  const authorityHash = authority.hash;
  const destinationLink = link && { path: link.path, target: link.target };
  const intent = { target: targetName, destination: destinationPath, binding, finalContent: plan.finalContent, authorityHash, ...(destinationLink ? { destinationLink } : {}) };
  const files = [...sources, targetSnapshot, destinationSnapshot];
  const hash = previewHash(files, intent);
  if (hash !== expectedHash) throw new Error("Profile v1 preview hash mismatch: manifest, artifact, target, destination, registration or intended footprint drifted. Preview again.");
  await assertProfileV1Preview(PATHS.runtimeHome, expectedHash, files, intent);
  const unchanged = targetSnapshot.bytes.equals(Buffer.from(binding)) && destinationSnapshot.exists && destinationSnapshot.bytes.equals(Buffer.from(plan.finalContent));
  await applyProfileV1Transaction({ runtimeHome: PATHS.runtimeHome, targetName, target: targetSnapshot, destination: destinationSnapshot,
    binding, finalContent: plan.finalContent, expectedHash, sources, authorityHash, ...(destinationLink ? { destinationLink } : {}),
    validateDestination: authority.validateDestination,
    validate: async () => {
      const current = await profileV1Authority(installed, candidate, plan, await snapshotRegular(installed.path), await snapshotRegular(destinationPath, true), binding, link);
      if (current.hash !== authorityHash) throw new Error("Profile v1 authority drifted under write lock.");
      await assertProfileV1Preview(PATHS.runtimeHome, expectedHash, files, intent);
    } });
  const report = { status: unchanged ? "unchanged" : "applied", profile: profile.name, target: targetName, previewHash: hash };
  if (!silent) {
    if (args.includes("--json")) console.log(JSON.stringify({ ...report, ...profileV1ApplyHandoff(targetName, hash) }, null, 2));
    else console.log(`Profile v1 ${report.status}: ${profile.name} → ${targetName}`);
  }
  return report;
}

/** A preview bound to a destination link refuses by name when that link no longer
 * resolves to the reviewed file, before planning reads through it. */
async function refuseDestinationLinkDrift(targetName: string, hash: string): Promise<void> {
  const reviewed = await readPersistedProfileV1Intent(PATHS.runtimeHome, targetName, hash);
  if (reviewed?.destinationLink) await assertDestinationLinkUnchanged(reviewed.destinationLink, reviewed.destination);
}

/** Until a target is bound to a manifest adopted from earlier Gentlesmith output, that region must
 * still hold exactly the interior the draft was built from: the digest recorded at adopt binds it.
 * Afterwards the region is ours and ordinary edits preview as replacements. */
function assertLegacyRegionAdoption(targetName: string, boundProfile: string, profilePath: string,
  adoption: ProfileAdoption | undefined, plan: RenderPlan, destination: Buffer): boolean {
  if (adoption?.origin !== "gentlesmith-region" || boundProfile === profilePath) return false;
  let interior: { sha256: string; bytes: Buffer } | undefined;
  try {
    const legacy = planLegacyRegionAdoption(destination);
    interior = { sha256: legacy.interiorSha256, bytes: legacy.interior };
  } catch { interior = undefined; }
  if (!interior || interior.sha256 !== adoption.sourceSha256 || !interior.bytes.equals(Buffer.from(plan.composed, "utf8"))) {
    throw new Error(`Target ${targetName} destination no longer holds the adopted Gentlesmith region bytes; run gentlesmith adopt --target ${targetName} again.`);
  }
  return true;
}

/** Profile v1 keeps generic collision/identity preflight, but adds positive,
 * exact-operation proofs. Missing evidence never becomes rewrite authority. */
async function profileV1Authority(installed: NamedTarget, candidate: TargetSpec, plan: RenderPlan,
  target: Awaited<ReturnType<typeof snapshotRegular>>, destination: Awaited<ReturnType<typeof snapshotRegular>>, binding: string,
  link?: DestinationLink) {
  let registration;
  try { registration = await readTargetRegistration(PATHS.runtimeHome, installed.name); }
  catch (error) { throw new Error(`Target registration is stale or invalid. Run gentlesmith target adopt ${quotePosixShellArg(installed.name)} to preview one-time registration, then run its exact next action. ${String(error)}`); }
  if (!registration) throw new Error(`One-time target registration is required. Run gentlesmith target adopt ${quotePosixShellArg(installed.name)} to preview adoption, then run its exact next action. No YAML or agent file has been changed.`);
  if (registration.resource.sha256 !== createHash("sha256").update(target.bytes).digest("hex")
    || registration.resource.dev !== target.dev || registration.resource.ino !== target.ino) throw new Error("Target registration/source mismatch.");
  const identityFor = createCommandIdentityFactory();
  const identities = await Promise.all([installed.path, destination.path].map(path => inspectFilesystemIdentity(identityFor(path))));
  const carriers = canonicalLocalManagerCarriers(identityFor, link);
  const [gentleAi, synaptic] = createLocalManagerOwnershipEvidenceProviders({
    home: process.env.HOME ?? homedir(), carriers,
    gentleAiVersionObserver: createGentleAiVersionObserver({path: process.env.PATH ?? "", cwd: process.cwd()}),
    supportedGentleAiVersions: SUPPORTED_GENTLE_AI_VERSIONS, fileScopedGentleAiVersions: FILE_SCOPED_GENTLE_AI_VERSIONS, synapticCarrierInputs: [identityFor(destination.path)],
    observedAt: "1970-01-01T00:00:00.000Z",
  });
  const local = localEvidenceProvider([
    { path: installed.path, identityInput: identityFor(installed.path), kind: "source" },
    { path: destination.path, identityInput: identityFor(destination.path), kind: "source" },
  ]);
  const external = (provider: OwnershipEvidenceProvider): OwnershipEvidenceProvider => {
    const normalize = (batch: OwnershipEvidenceBatch): OwnershipEvidenceBatch => ({ ...batch,
      claims: batch.claims.map(claim => ({ ...claim, ownerId: `observed-external:${provider.providerId}` })) });
    return { providerId: provider.providerId, collect: async () => normalize(await provider.collect()),
      revalidate: async previous => normalize(await provider.revalidate(previous)) };
  };
  const ports = { filesystem: { inspect: inspectFilesystemIdentity, revalidate: revalidateFilesystemIdentity },
    evidenceProviders: [gentleAi, synaptic, local].map(external) };
  const preflight = await prepareOwnershipPreflight({operationId: `v1:${installed.name}`, claims: [
    { identityInput: identityFor(installed.path), claim: { claimId: "v1:profile-scalar", ownerId: "gentlesmith", resourceId: "pending", ancestorResourceIds: [], mode: "config-entry", selector: "profile" } },
    { identityInput: identityFor(destination.path), claim: { claimId: "v1:own-splice", ownerId: "gentlesmith", resourceId: "pending", ancestorResourceIds: [], mode: "managed-region", regionId: "gentlesmith:document" } },
  ]}, ports);
  if (!preflight.prepared) throw new Error(`ownership preflight blocked: ${preflight.diagnostics.filter(d=>d.severity === "block").map(d=>d.code).join(", ")}`);
  const recheck = await revalidateOwnershipPreflight(preflight.prepared, ports);
  if (!recheck.valid) throw new Error("Profile v1 ownership evidence drifted.");
  const destinationIdentity = identities[1]!;
  // Another agent's instruction file is not this write's resource: binding its evidence made
  // applying one target invalidate every pending preview of the others.
  const evidence = scopeManagerEvidenceToWrite(preflight.prepared.evidence, identities,
    await Promise.all(carriers.map(({ identityInput }) => inspectFilesystemIdentity(identityInput))));
  if (destinationIdentity.exists !== destination.exists || (destination.exists
    && destinationIdentity.inodeKey !== `inode:${destination.dev}:${destination.ino}`)) throw new Error("Destination source identity mismatch.");
  let footprint: unknown;
  if (plan.adoption) {
    // The selected-byte confirmation is the span planned from the reviewed bytes;
    // its digest is inside the proofs, so the confirmed preview hash binds it.
    const adopted = proveAdoptionFootprint({ identity: destinationIdentity, source: destination.bytes,
      final: Buffer.from(plan.finalContent), block: Buffer.from(plan.block), evidence,
      selectedByteConfirmationSha256: plan.adoption.selectedSha256 });
    if (adopted.status !== "allow") throw new Error(`Profile v1 write footprint blocked: ${adopted.reason}`);
    footprint = adopted.proofs;
  } else {
    const splice = proveWriteFootprint({phase: "preview", identity: destinationIdentity, source: destination.bytes,
      final: Buffer.from(plan.finalContent), evidence,
      intent: {kind: "own-managed-splice", placement: candidate.mode === "prepend" ? "prepend" : "append", block: Buffer.from(plan.block)} });
    if (splice.status !== "allow") throw new Error(`Profile v1 write footprint blocked: ${splice.reason}`);
    footprint = splice.proof;
  }
  const oldProfile = parseDocument(target.bytes.toString()).get("profile");
  if (typeof oldProfile !== "string" || (binding !== target.bytes.toString()
    && !exactProfileScalarEdit(target.bytes.toString(), binding, oldProfile, candidate.profile))) throw new Error("Profile v1 binding footprint invalid.");
  // The registration is freshly read and scoped to this exact definition, not a
  // caller-declared root, boolean, manager label or historical ownership claim.
  const ancestorIdentities = await Promise.all(identities.map(async i => {
    const path = i.exists ? dirname(i.canonicalPath) : i.realNearestExistingPath;
    const info = await lstat(path);
    return {path, dev: info.dev, ino: info.ino};
  }));
  const authority = { version: 1, registration, identities, ancestorIdentities, splice: footprint,
    binding: {kind: "registered-profile-scalar", canonicalPath: registration.resource.canonicalPath,
      sourceSha256: registration.resource.sha256, finalSha256: createHash("sha256").update(binding).digest("hex")},
    // Another agent's instruction file is not this write's resource: binding its evidence made
    // applying one target invalidate every pending preview of the others.
    evidence: evidence.map(({observedAt, ...batch}) => batch) };
  // The binding and its local source evidence change under our control. Freeze
  // only manager evidence and destination identity for the later write boundary.
  const managerPorts = { ...ports, evidenceProviders: ports.evidenceProviders.slice(0, 2) };
  const destinationPrepared = { ...preflight.prepared, identitySnapshots: [destinationIdentity],
    evidence: preflight.prepared.evidence.slice(0, 2), providerIds: preflight.prepared.providerIds.slice(0, 2),
    evidenceFingerprints: preflight.prepared.evidenceFingerprints.slice(0, 2) };
  return { hash: createHash("sha256").update(JSON.stringify(authority)).digest("hex"),
    displayPaths: { bindingPath: registration.resource.canonicalPath, destinationPath: destinationIdentity.canonicalPath },
    validateDestination: async () => {
      const result = await revalidateOwnershipPreflight(destinationPrepared, managerPorts);
      if (!result.valid) throw new Error("Profile v1 destination ownership evidence drifted before write.");
    } };
}

function renderProfileV1Binding(bytes: Buffer, profilePath: string): string {
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("Installed target is not valid UTF-8."); }
  const document = parseDocument(source);
  if (document.errors.length > 0 || !isMap(document.contents)) {
    throw new Error("Installed target is not a valid YAML mapping.");
  }
  const node = document.get("profile", true);
  if (!isScalar(node) || typeof node.value !== "string" || !node.range) throw new Error("Installed target requires a direct profile string scalar.");
  if (node.value === profilePath) return source;
  const binding = source.slice(0, node.range[0]) + JSON.stringify(profilePath) + source.slice(node.range[1]);
  if (!exactProfileScalarEdit(source, binding, node.value, profilePath)) throw new Error("Target binding is not an exact top-level profile scalar edit.");
  return binding;
}

async function runProfileV1Preview(args: string[], silent = false) {
  if (args.includes("--apply") || args.includes("--force")) {
    throw new Error("Profile v1 preview is read-only; --apply and --force are not accepted.");
  }
  validateProfileV1Options(args, ["--profile","--target"], ["--json"]);
  const profileInput = readSingleFlag(args, "--profile");
  const targetName = readSingleFlag(args, "--target");
  if (!profileInput || !targetName) {
    throw new Error("Usage: gentlesmith v1 preview --profile <manifest.yaml> --target <installed-target> [--json]");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(targetName)) {
    throw new Error(`Invalid target name: ${targetName}`);
  }
  const profilePath = resolveUserPath(profileInput);
  if (!profilePath.endsWith(".yaml")) throw new Error("Profile v1 preview requires a .yaml manifest.");
  const profile = await loadProfileManifest(profilePath);
  const installed = await loadInstalledTarget(PATHS, targetName);
  if (!installed) throw new Error(`Target not installed: ${targetName}`);
  if (installed.spec.enabled !== true) throw new Error(`Target is disabled or lacks an explicit enabled: true binding: ${targetName}`);
  if (installed.spec.mode !== "managed-block" && installed.spec.mode !== "prepend") {
    throw new Error(`Profile v1 preview does not support target mode ${installed.spec.mode}.`);
  }

  const candidate = { ...installed.spec, profile: profilePath };
  let changes: Array<Record<string, string>> = [];
  const conflicts: string[] = [];
  let hash: string | undefined;
  let previewPath: string | undefined;
  let view: GuideView | undefined;
  try {
    const collisionKey = destinationCollisionKey(candidate);
    const colliding = (await listInstalledTargets(PATHS))
      .filter((target) => target.name !== targetName && target.spec.enabled !== false)
      .filter((target) => collisionKey !== null && destinationCollisionKey(target.spec) === collisionKey)
      .map((target) => target.name);
    if (colliding.length > 0) {
      throw new Error(`Destination is also used by enabled target(s): ${colliding.join(", ")}`);
    }
    const plan = await planTarget(targetName, candidate, []);
    if (!plan) throw new Error("Target was skipped by repository safety check.");
    // A linked destination is resolved once here; the preview binds the link and the file it names.
    const link = await resolveDestinationLink(plan.destinationResolved);
    const destinationPath = link?.resolved ?? plan.destinationResolved;
    const sourcePaths = [profilePath, ...profile.artifacts.map((artifact) => resolve(dirname(profilePath), artifact.ref))];
    const sources = await Promise.all(sourcePaths.map((path) => snapshotRegular(path)));
    const targetSnapshot = await snapshotRegular(installed.path);
    const destinationSnapshot = await snapshotRegular(destinationPath, true);
    await assertProfileV1ResourceSeparation(targetSnapshot, destinationSnapshot, sources);
    const binding = renderProfileV1Binding(targetSnapshot.bytes, profilePath);
    const legacyAdoption = assertLegacyRegionAdoption(targetName, installed.spec.profile, profilePath, profile.adoption, plan, destinationSnapshot.bytes);
    const authority = await profileV1Authority(installed, candidate, plan, targetSnapshot, destinationSnapshot, binding, link);
    const authorityHash = authority.hash;
    const intent = {target: targetName, destination: destinationPath, binding, finalContent: plan.finalContent, authorityHash,
      ...(link ? { destinationLink: { path: link.path, target: link.target } } : {})};
    previewPath = await persistProfileV1Preview(PATHS.runtimeHome, [...sources, targetSnapshot, destinationSnapshot], intent);
    hash = previewHash([...sources, targetSnapshot, destinationSnapshot], intent);
    const own = inspectManagedRegionBytes(destinationSnapshot.bytes).spans.find(span => span.owner === "gentlesmith");
    view = { bindingBefore: reviewBytes(targetSnapshot.bytes), bindingAfter: binding,
      controlledBefore: own ? reviewBytes(destinationSnapshot.bytes.subarray(own.range.utf8Start, own.range.utf8End)) : "",
      controlledAfter: plan.block, destination: plan.destinationResolved,
      display: { ...authority.displayPaths, profileName: profile.name, agent: installed.spec.agent,
        instructionsBefore: guideInstructionBody(destinationSnapshot.bytes), instructionsAfter: guideInstructionBody(Buffer.from(plan.block)),
        requiresExactReview: guideInstructionBody(destinationSnapshot.bytes) === undefined || !Buffer.from(targetSnapshot.bytes.toString("utf8")).equals(targetSnapshot.bytes) } };
    if (installed.spec.profile !== profilePath) {
      changes.push({ kind: "binding", from: installed.spec.profile, to: profilePath });
    }
    if (plan.changeType !== "noop") {
      changes.push({ kind: "destination", path: plan.destinationResolved, action: plan.changeType });
    } else if (legacyAdoption) {
      // The reviewed replacement reproduces the region exactly; the transaction still records it.
      changes.push({ kind: "destination", path: plan.destinationResolved, action: "replace-block", bytes: "unchanged" });
    }
  } catch (error) {
    changes = [];
    conflicts.push(error instanceof Error ? error.message : String(error));
  }

  const report = {
    mode: "read-only",
    profile: profile.name,
    manifest: profilePath,
    target: {
      name: targetName,
      agent: installed.spec.agent,
      mode: installed.spec.mode,
      boundProfile: installed.spec.profile,
      destination: resolveUserPath(installed.spec.destination),
    },
    changes,
    conflicts,
    previewHash: hash,
    previewPath,
    nextAction: conflicts.length > 0
      ? "Resolve conflicts, then preview again. No binding or destination was changed."
      : `gentlesmith v1 apply --profile ${quotePosixShellArg(profilePath)} --target ${quotePosixShellArg(targetName)} --preview-hash ${quotePosixShellArg(hash!)} --apply`,
  };
  if (silent) return { ...report, view };
  if (args.includes("--json")) {
    const nextActionJson = conflicts.length === 0 && hash ? `${report.nextAction} --json` : undefined;
    console.log(JSON.stringify({ ...report, nextActionJson }, null, 2));
    return { ...report, view };
  }
  console.log(`Profile v1 preview: ${report.profile} → ${targetName}`);
  console.log(`Current binding: ${report.target.boundProfile}`);
  console.log(`Destination: ${report.target.destination}`);
  if (hash) console.log(`Preview hash: ${hash}`);
  for (const change of changes) console.log(`Would change ${change.kind}: ${change.from ?? change.path} → ${change.to ?? change.action}`);
  for (const conflict of conflicts) console.log(`Conflict: ${conflict}`);
  if (conflicts.length === 0) console.log("Review this result, then run:");
  console.log(report.nextAction);
  return { ...report, view };
}

function validateProfileV1Options(args: string[], values: string[], switches: string[]): void {
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (seen.has(flag) || (!values.includes(flag) && !switches.includes(flag))) {
      throw new Error(`Unknown or ambiguous Profile v1 option: ${flag}`);
    }
    seen.add(flag);
    if (values.includes(flag) && (!args[++i] || args[i]!.startsWith("--"))) {
      throw new Error(`Missing Profile v1 option value: ${flag}`);
    }
  }
}
