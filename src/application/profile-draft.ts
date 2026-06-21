import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import { parse as parseYAML, stringify as stringifyYAML } from "yaml";
import { renderManagedMarkdown } from "../adapters/markdown-managed-block";
import type { ArtifactDocument, ArtifactType, Privacy } from "../domain/artifact";
import { buildResourceGraph } from "../domain/resource-graph";
import type {
  ProfileCapabilityRef,
  ProfileCapabilityType,
  ProfileManifestV1,
  ProfileSkillRef,
} from "../domain/profile";
import { discoverSkills, type SkillHit } from "./discover-skills";
import type { CapabilityCandidate, ScanSetupResult } from "./scan-setup";
import {
  writeAssimilatedProfileBundle,
  type AssimilatedArtifact,
  type AssimilatedProfileBundle,
} from "../importers/profile-assimilator";

interface LegacyProfile {
  name: string;
  description?: string;
  include: string[];
  skills?: string[];
}

interface AssessmentContext {
  intent?: {
    desiredState?: string;
  };
  scan: ScanSetupResult;
  environmentEvidence?: {
    instructionOwnership?: Array<{
      path: string;
      evidenceClass: "live-instruction" | "rendered-preview";
      personaOwners: string[];
    }>;
  };
}

export interface CreateProfileDraftInput {
  assessmentDir: string;
  profileName: string;
  draftName: string;
  outDir: string;
  runtimeHome: string;
  packageRoot: string;
  dryRun?: boolean;
}

export interface ProfileDraftResult {
  manifestPath: string;
  wroteFiles: boolean;
  liveFilesChanged: false;
  targets: string[];
  previews: Array<{ target: string; path: string }>;
  migrationPreviews: MigrationPreviewPlan[];
  artifacts: Array<{ ref: string; type: ArtifactType; privacy: Privacy }>;
  capabilities: Array<{
    id: string;
    type: ProfileCapabilityType;
    provider?: string;
    ownership?: ProfileCapabilityRef["ownership"];
    portability?: ProfileCapabilityRef["portability"];
    targets: string[];
  }>;
  skills: ProfileSkillRef[];
  unassignedCapabilities: Array<{ id: string; kind: CapabilityCandidate["kind"]; target: string }>;
  capabilityReview: CapabilityReviewItem[];
  personaReview: PersonaReviewItem[];
  migrationReadiness: MigrationReadinessItem[];
}

export interface CapabilityReviewItem {
  id: string;
  kind: CapabilityCandidate["kind"];
  target: string;
  disposition: "target-native" | "infrastructure" | "generated-profile";
  recommendation: "preserve" | "replace-after-validation";
}

export interface PersonaReviewItem {
  target: string;
  path: string;
  owners: string[];
  status: "aligned" | "conflict" | "missing-desired" | "unknown";
}

export interface MigrationReadinessItem {
  target: string;
  status: "ready" | "blocked-persona-ownership" | "review";
  reason: string;
}

export type MigrationStrategy = "marked-persona" | "section-aware-persona";

export interface MigrationPreviewPlan {
  target: string;
  path: string;
  sourcePath: string;
  sourceSha256: string;
  strategy: MigrationStrategy;
}

const GENTLEMAN_PERSONA_FINGERPRINT = "Senior Architect, 15+ years experience, GDE & MVP";
const PERSONA_SECTION_HEADINGS = new Set([
  "personality",
  "language",
  "tone",
  "philosophy",
  "expertise",
  "behavior",
]);

export async function createProfileDraftFromAssessment(
  input: CreateProfileDraftInput,
): Promise<ProfileDraftResult> {
  requireSafeName(input.profileName, "profileName");
  requireSafeName(input.draftName, "draftName");
  const context = await loadAssessmentContext(input.assessmentDir);
  for (const capability of context.scan.capabilities) requireSafeTarget(capability.target);
  const profile = await loadLegacyProfile(input.runtimeHome, input.packageRoot, input.profileName);
  const stageDir = `${input.outDir}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const writeDir = input.dryRun ? input.outDir : stageDir;
  const artifacts = await Promise.all(profile.include.map((ref) =>
    promoteLegacyFragment(input.runtimeHome, input.packageRoot, writeDir, ref)
  ));
  const capabilitySelection = selectProfileCapabilities(profile.include, context.scan.capabilities);
  const capabilities = promoteCapabilities(capabilitySelection.selected);
  const discoveredSkills = await discoverSkills(context.scan.homeDir);
  const skills = promoteSkills(profile.skills ?? [], discoveredSkills);
  const targets = Array.from(new Set(capabilitySelection.selected.map((item) =>
    requireSafeTarget(item.target)
  ))).sort();
  const unassignedCapabilities = capabilitySelection.unassigned.map(({ id, kind, target }) => ({
    id,
    kind,
    target,
  }));
  const capabilityReview = buildCapabilityReview(capabilitySelection.unassigned);
  const personaReview = buildPersonaReview(context);
  const migrationReadiness = buildMigrationReadiness(personaReview);
  const manifest: ProfileManifestV1 = {
    schemaVersion: 1,
    name: input.draftName,
    description: context.intent?.desiredState ?? profile.description ?? `Draft promoted from ${profile.name}.`,
    artifacts: artifacts.map((artifact) => ({
      ref: artifact.ref,
      exposure: "embed",
    })),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(targets.length > 0
      ? {
          targets: Object.fromEntries(targets.map((target) => [
            target,
            { adapter: "markdown-managed-block" },
          ])),
        }
      : {}),
  };
  const stagedManifestPath = join(writeDir, "gentlesmith.profile.yaml");
  const manifestPath = join(input.outDir, "gentlesmith.profile.yaml");
  const bundle: AssimilatedProfileBundle = {
    manifest,
    manifestPath: stagedManifestPath,
    manifestContent: stringifyYAML(manifest, { lineWidth: 0 }),
    artifacts,
    skipped: [],
    warnings: [],
  };

  const previews = targets.map((target) => ({
    target,
    path: join(input.outDir, "previews", `${target}.md`),
  }));
  const migrationPreviews = await buildMigrationPreviewPlans(
    personaReview,
    context.scan.homeDir,
    input.outDir,
  );
  if (!input.dryRun) {
    if (existsSync(input.outDir)) throw new Error(`Refusing to overwrite existing draft directory: ${input.outDir}`);
    await assertNoSymlinkedOutputAncestors(input.outDir);
    await mkdir(dirname(input.outDir), { recursive: true });
    try {
      await writeAssimilatedProfileBundle(bundle);
      const graph = await buildResourceGraph(manifest, { baseDir: writeDir });
      const stagedPreviews = previews.map((preview) => ({
        ...preview,
        path: join(writeDir, "previews", `${preview.target}.md`),
      }));
      await writeTargetPreviews(stagedPreviews, graph);
      await writeOwnershipMigrationPreviews({
        previews: migrationPreviews.map((preview) => ({
          ...preview,
          path: join(writeDir, "migration-previews", `${preview.target}.md`),
        })),
        graph,
        homeDir: context.scan.homeDir,
      });
      await writeDraftReview(join(writeDir, "draft-review.json"), {
        sourceProfile: profile.name,
        desiredState: context.intent?.desiredState,
        targets,
        capabilities: capabilities.map(({ id, type, provider, ownership, portability, targets }) => ({
          id,
          type,
          provider,
          ownership,
          portability,
          targets: targets ?? [],
        })),
        skills,
        unassignedCapabilities,
        capabilityReview,
        personaReview,
        migrationReadiness,
        previews,
        migrationPreviews,
        appliedChanges: false,
      });
      await rename(writeDir, input.outDir);
    } catch (error) {
      await rm(writeDir, { recursive: true, force: true });
      throw error;
    }
  }

  return {
    manifestPath,
    wroteFiles: !input.dryRun,
    liveFilesChanged: false,
    targets,
    previews,
    migrationPreviews,
    artifacts: artifacts.map((artifact) => ({
      ref: artifact.ref,
      type: artifact.document.frontmatter.type,
      privacy: artifact.document.frontmatter.privacy ?? "public",
    })),
    capabilities: capabilities.map((capability) => ({
      id: capability.id,
      type: capability.type,
      provider: capability.provider,
      ownership: capability.ownership,
      portability: capability.portability,
      targets: capability.targets ?? [],
    })),
    skills,
    unassignedCapabilities,
    capabilityReview,
    personaReview,
    migrationReadiness,
  };
}

async function buildMigrationPreviewPlans(
  personaReview: PersonaReviewItem[],
  homeDir: string,
  outDir: string,
): Promise<MigrationPreviewPlan[]> {
  const plans: MigrationPreviewPlan[] = [];
  for (const item of personaReview) {
    const sourcePath = await resolveSafeLiveInstructionPath(homeDir, item.path);
    const currentBytes = await readFile(sourcePath);
    const current = currentBytes.toString("utf8");
    const hasOwnedPersonaBlock =
      /<!-- gentle-ai:persona -->[\s\S]*?<!-- \/gentle-ai:persona -->/.test(current);
    const canDecomposeUnmarkedPersona =
      item.status !== "aligned" && decomposeUnmarkedGentlemanPersona(current) !== undefined;
    if (!hasOwnedPersonaBlock && !canDecomposeUnmarkedPersona) continue;
    plans.push({
      target: item.target,
      path: join(outDir, "migration-previews", `${item.target}.md`),
      sourcePath: item.path,
      sourceSha256: createHash("sha256").update(currentBytes).digest("hex"),
      strategy: hasOwnedPersonaBlock ? "marked-persona" : "section-aware-persona",
    });
  }
  return plans;
}

async function writeOwnershipMigrationPreviews(input: {
  previews: MigrationPreviewPlan[];
  graph: Awaited<ReturnType<typeof buildResourceGraph>>;
  homeDir: string;
}): Promise<void> {
  if (input.previews.length === 0) return;
  await mkdir(dirname(input.previews[0].path));

  for (const preview of input.previews) {
    const sourcePath = await resolveSafeLiveInstructionPath(input.homeDir, preview.sourcePath);
    const current = await readFile(sourcePath, "utf8");
    const rendered = renderManagedMarkdown({ graph: input.graph, targetName: preview.target }).content.trim();
    const ownedBlock = [
      "<!-- gentle-ai-overlay:gentlesmith -->",
      rendered,
      "<!-- /gentle-ai-overlay:gentlesmith -->",
    ].join("\n");
    const withoutOwnedBlocks = current
      .replace(/<!-- gentle-ai-overlay:gentlesmith -->[\s\S]*?<!-- \/gentle-ai-overlay:gentlesmith -->/g, "")
      .replace(/<!-- gentle-ai:persona -->[\s\S]*?<!-- \/gentle-ai:persona -->/g, "");
    const hasRemainingGentlemanPersona = withoutOwnedBlocks
      .toLowerCase()
      .includes(GENTLEMAN_PERSONA_FINGERPRINT.toLowerCase());
    const preserved = (
      preview.strategy === "section-aware-persona" || hasRemainingGentlemanPersona
        ? decomposeUnmarkedGentlemanPersona(withoutOwnedBlocks)
        : withoutOwnedBlocks
    )?.trim();
    if (preserved === undefined) {
      throw new Error(`Could not safely decompose unmarked persona for ${preview.target}.`);
    }
    const content = [
      `<!-- gentlesmith-migration-preview target=${preview.target} -->`,
      ownedBlock,
      ...(preserved ? ["", preserved] : []),
      "",
    ].join("\n");
    const handle = await open(preview.path, "wx");
    try {
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
  }
}

function decomposeUnmarkedGentlemanPersona(content: string): string | undefined {
  if (!content.toLowerCase().includes(GENTLEMAN_PERSONA_FINGERPRINT.toLowerCase())) {
    return undefined;
  }

  const matches = findMarkdownH2Sections(content);
  if (matches.length === 0) return undefined;

  const retained = [content.slice(0, matches[0].index)];
  let removedPersonaSection = false;
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const start = match.index;
    const end = matches[index + 1]?.index ?? content.length;
    const section = content.slice(start, end);
    const heading = normalizeSectionHeading(match.heading);
    const isPersonaSection =
      PERSONA_SECTION_HEADINGS.has(heading) || heading === "persona scope";

    if (!isPersonaSection) {
      retained.push(section);
      continue;
    }
    if (section.includes("<!-- gentle-ai:")) return undefined;
    removedPersonaSection = true;
  }

  if (!removedPersonaSection) return undefined;
  const decomposed = retained.join("");
  if (decomposed.toLowerCase().includes(GENTLEMAN_PERSONA_FINGERPRINT.toLowerCase())) {
    return undefined;
  }
  return decomposed;
}

function findMarkdownH2Sections(content: string): Array<{ index: number; heading: string }> {
  const sections: Array<{ index: number; heading: string }> = [];
  let offset = 0;
  let fence: { marker: "`" | "~"; length: number } | undefined;

  for (const line of content.match(/[^\n]*(?:\n|$)/g) ?? []) {
    const withoutNewline = line.replace(/\r?\n$/, "");
    const fenceMatch = withoutNewline.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0] as "`" | "~";
      if (!fence) {
        fence = { marker, length: fenceMatch[1].length };
      } else if (
        fence.marker === marker &&
        fenceMatch[1].length >= fence.length &&
        withoutNewline.slice(fenceMatch[0].length).trim() === ""
      ) {
        fence = undefined;
      }
    } else if (!fence) {
      const headingMatch = withoutNewline.match(/^##\s+(.+)$/);
      if (headingMatch) sections.push({ index: offset, heading: headingMatch[1] });
    }
    offset += line.length;
  }
  return sections;
}

function normalizeSectionHeading(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

async function writeTargetPreviews(
  previews: Array<{ target: string; path: string }>,
  graph: Awaited<ReturnType<typeof buildResourceGraph>>,
): Promise<void> {
  if (previews.length === 0) return;
  const directory = dirname(previews[0].path);
  if (existsSync(directory)) {
    const directoryStat = await lstat(directory);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      throw new Error(`Refusing unsafe preview directory: ${directory}`);
    }
  } else {
    await mkdir(directory);
  }

  for (const preview of previews) {
    const rendered = renderManagedMarkdown({ graph, targetName: preview.target });
    const handle = await open(preview.path, "wx");
    try {
      await handle.writeFile(
        `<!-- gentlesmith-preview target=${preview.target} -->\n${rendered.content}`,
        "utf8",
      );
    } finally {
      await handle.close();
    }
  }
}

async function writeDraftReview(path: string, review: Record<string, unknown>): Promise<void> {
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(`${JSON.stringify(review, null, 2)}\n`, "utf8");
  } finally {
    await handle.close();
  }
}

async function loadAssessmentContext(assessmentDir: string): Promise<AssessmentContext> {
  const path = join(assessmentDir, "assessment-context.json");
  const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<AssessmentContext>;
  if (!parsed.scan || !Array.isArray(parsed.scan.capabilities)) {
    throw new Error(`Invalid assessment context: ${path}`);
  }
  return parsed as AssessmentContext;
}

async function loadLegacyProfile(
  runtimeHome: string,
  packageRoot: string,
  profileName: string,
): Promise<LegacyProfile> {
  const localPath = join(runtimeHome, "profiles", `${profileName}.yaml`);
  const localRoot = join(runtimeHome, "profiles");
  const packageProfilesRoot = join(packageRoot, "profiles");
  const root = existsSync(localPath) ? localRoot : packageProfilesRoot;
  const path = await resolveSafeFile(root, `${profileName}.yaml`, "legacy profile");
  const parsed = parseYAML(await readFile(path, "utf8")) as Partial<LegacyProfile>;
  if (!parsed || typeof parsed.name !== "string" || !Array.isArray(parsed.include)) {
    throw new Error(`Invalid legacy profile: ${path}`);
  }
  if (!parsed.include.every((ref) => typeof ref === "string" && ref.trim())) {
    throw new Error(`Invalid legacy profile include list: ${path}`);
  }
  if (parsed.skills !== undefined && (
    !Array.isArray(parsed.skills) ||
    !parsed.skills.every((skill) => typeof skill === "string" && skill.trim().length > 0)
  )) {
    throw new Error(`Invalid legacy profile skills list: ${path}`);
  }
  for (const ref of parsed.include) requirePortableRelativeRef(ref);
  return parsed as LegacyProfile;
}

function promoteSkills(skillIds: string[], discovered: SkillHit[]): ProfileSkillRef[] {
  return Array.from(new Set(skillIds)).sort().map((id) => {
    const matches = discovered.filter((skill) => skill.name === id);
    const provider = matches.find((skill) => skill.provider)?.provider;
    const targets = Array.from(new Set(matches
      .map((skill) => skillTarget(skill.source))
      .filter((target): target is string => Boolean(target)))).sort();
    const sources = Object.fromEntries(matches.map((skill) => [skill.source, skill.path]));
    const registryPath = matches.find((skill) => skill.registryPath)?.registryPath;
    const generationEngine = matches.find((skill) => skill.generationEngine)?.generationEngine;
    return {
      id,
      description: `External skill referenced by the source profile: ${id}.`,
      ...(provider ? { provider } : {}),
      ownership: "external",
      portability: "snapshot",
      privacy: "private",
      ...(targets.length > 0 ? { targets } : {}),
      ...(matches.length > 0
        ? {
            overrides: {
              sources,
              ...(registryPath ? { registryPath } : {}),
              ...(generationEngine ? { generationEngine } : {}),
            },
          }
        : {}),
    };
  });
}

function skillTarget(source: SkillHit["source"]): string | undefined {
  switch (source) {
    case "claude":
    case "codex":
    case "gemini":
    case "opencode":
      return source;
    default:
      return undefined;
  }
}

async function promoteLegacyFragment(
  runtimeHome: string,
  packageRoot: string,
  outDir: string,
  sourceRef: string,
): Promise<AssimilatedArtifact> {
  requirePortableRelativeRef(sourceRef);
  const localRoot = join(runtimeHome, "fragments-local");
  const packageRootFragments = join(packageRoot, "fragments");
  const localPath = join(localRoot, `${sourceRef}.md`);
  const isLocal = existsSync(localPath);
  const sourcePath = await resolveSafeFile(
    isLocal ? localRoot : packageRootFragments,
    `${sourceRef}.md`,
    "legacy fragment",
  );
  const body = (await readFile(sourcePath, "utf8")).trim();
  const type = artifactTypeFor(sourceRef);
  const privacy = privacyFor(sourceRef, isLocal);
  const ref = posix.join("artifacts", artifactFolder(type), `${artifactRelativeRef(type, sourceRef)}.md`);
  const name = basename(sourceRef);
  const document: ArtifactDocument = {
    ref,
    frontmatter: {
      name,
      type,
      description: `Promoted from legacy fragment ${sourceRef}.`,
      privacy,
    },
    body,
    warnings: [],
  };
  const content = [
    "---",
    stringifyYAML(document.frontmatter, { lineWidth: 0 }).trim(),
    "---",
    "",
    body,
    "",
  ].join("\n");

  return {
    ref,
    path: join(outDir, ...ref.split("/")),
    document,
    content,
  };
}

function promoteCapabilities(candidates: CapabilityCandidate[]): ProfileCapabilityRef[] {
  const grouped = new Map<string, ProfileCapabilityRef>();
  const typesById = new Map<string, ProfileCapabilityType>();
  for (const candidate of candidates) {
    const type = capabilityTypeFor(candidate.kind);
    const previousType = typesById.get(candidate.id);
    if (previousType && previousType !== type) {
      throw new Error(
        `Capability ${candidate.id} has conflicting detected types: ${previousType} and ${type}.`,
      );
    }
    typesById.set(candidate.id, type);
    const key = candidate.id;
    const current = grouped.get(key);
    if (current) {
      current.targets = Array.from(new Set([...(current.targets ?? []), candidate.target])).sort();
      const sources = current.overrides?.sources as Record<string, string>;
      sources[candidate.target] = candidate.sourcePath;
      continue;
    }
    grouped.set(key, {
      id: candidate.id,
      type,
      description: `Detected ${candidate.kind} capability from the local ${candidate.target} setup.`,
      ownership: "external",
      portability: "snapshot",
      privacy: "local",
      targets: [candidate.target],
      overrides: {
        sources: {
          [candidate.target]: candidate.sourcePath,
        },
      },
    });
  }
  return Array.from(grouped.values()).sort((left, right) =>
    `${left.id}:${left.type}`.localeCompare(`${right.id}:${right.type}`)
  );
}

function selectProfileCapabilities(
  include: string[],
  candidates: CapabilityCandidate[],
): { selected: CapabilityCandidate[]; unassigned: CapabilityCandidate[] } {
  const integrationNames = include
    .filter((ref) => ref.startsWith("integrations/"))
    .map((ref) => basename(ref).toLowerCase());
  const selected: CapabilityCandidate[] = [];
  const unassigned: CapabilityCandidate[] = [];

  for (const candidate of candidates) {
    const id = candidate.id.toLowerCase();
    const matchesIntegration = integrationNames.some((name) =>
      id === name || id.startsWith(`${name}-`) || id.includes(`@${name}`)
    );
    (matchesIntegration ? selected : unassigned).push(candidate);
  }
  return { selected, unassigned };
}

function buildCapabilityReview(candidates: CapabilityCandidate[]): CapabilityReviewItem[] {
  return candidates.map((candidate) => {
    const generatedProfile = candidate.kind === "agent" && candidate.id.startsWith("gentlesmith-");
    const infrastructure = candidate.kind === "agent" && (
      candidate.id === "gentle-orchestrator" || candidate.id.startsWith("sdd-")
    );
    return {
      id: candidate.id,
      kind: candidate.kind,
      target: candidate.target,
      disposition: generatedProfile
        ? "generated-profile"
        : infrastructure
          ? "infrastructure"
          : "target-native",
      recommendation: generatedProfile ? "replace-after-validation" : "preserve",
    };
  });
}

function buildPersonaReview(context: AssessmentContext): PersonaReviewItem[] {
  return (context.environmentEvidence?.instructionOwnership ?? [])
    .filter((entry) => entry.evidenceClass === "live-instruction")
    .flatMap((entry) => {
      const target = targetFromInstructionPath(entry.path);
      if (!target) return [];
      const owners = [...entry.personaOwners];
      const hasDesired = owners.includes("gentlesmith-jarvis");
      return [{
        target,
        path: entry.path,
        owners,
        status: owners.length === 0
          ? "unknown" as const
          : hasDesired && owners.length === 1
            ? "aligned" as const
            : hasDesired
              ? "conflict" as const
              : "missing-desired" as const,
      }];
    })
    .sort((left, right) => left.target.localeCompare(right.target));
}

function buildMigrationReadiness(personaReview: PersonaReviewItem[]): MigrationReadinessItem[] {
  return personaReview.map((item) => {
    if (item.status === "aligned") {
      return {
        target: item.target,
        status: "ready",
        reason: "Jarvis is the only detected live persona.",
      };
    }
    if (item.status === "conflict") {
      return {
        target: item.target,
        status: "blocked-persona-ownership",
        reason: "Jarvis and another persona are both live.",
      };
    }
    if (item.status === "missing-desired" && item.owners.length > 0) {
      return {
        target: item.target,
        status: "blocked-persona-ownership",
        reason: "A different persona is live; prepending Jarvis would create a conflict.",
      };
    }
    return {
      target: item.target,
      status: "review",
      reason: "Persona ownership could not be established from live evidence.",
    };
  });
}

function targetFromInstructionPath(path: string): string | undefined {
  if (/[\\/]\.claude[\\/](?:CLAUDE|AGENTS)\.md$/i.test(path)) return "claude";
  if (/[\\/]\.codex[\\/]AGENTS?\.md$/i.test(path)) return "codex";
  if (/[\\/]\.config[\\/]opencode[\\/]AGENTS\.md$/i.test(path)) return "opencode";
  if (/[\\/]\.gemini[\\/](?:GEMINI|AGENTS)\.md$/i.test(path)) return "gemini";
  return undefined;
}

function capabilityTypeFor(kind: CapabilityCandidate["kind"]): ProfileCapabilityType {
  if (kind === "mcp") return "mcp";
  if (kind === "hook") return "hook";
  return "tool";
}

function artifactTypeFor(ref: string): ArtifactType {
  if (ref.startsWith("rules/")) return "rule";
  if (ref.startsWith("workflows/")) return "workflow";
  if (ref.startsWith("integrations/")) return "capability-ref";
  if (ref.startsWith("prompts/")) return "prompt";
  if (ref.startsWith("skills/")) return "skill-ref";
  return "context";
}

function privacyFor(ref: string, isLocal: boolean): Privacy {
  if (isLocal) return "private";
  if (ref === "env/secrets" || ref.startsWith("local/")) return "local";
  if (ref.startsWith("env/")) return "private";
  return "public";
}

function artifactFolder(type: ArtifactType): string {
  switch (type) {
    case "rule":
      return "rules";
    case "workflow":
      return "workflows";
    case "prompt":
      return "prompts";
    case "context":
      return "context";
    case "skill-ref":
      return "skills";
    case "capability-ref":
      return "capabilities";
  }
}

function artifactRelativeRef(type: ArtifactType, sourceRef: string): string {
  const prefixByType: Partial<Record<ArtifactType, string>> = {
    rule: "rules/",
    workflow: "workflows/",
    prompt: "prompts/",
    "skill-ref": "skills/",
    "capability-ref": "integrations/",
  };
  const prefix = prefixByType[type];
  return prefix && sourceRef.startsWith(prefix) ? sourceRef.slice(prefix.length) : sourceRef;
}

function requireSafeName(value: string, label: string): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(value)) {
    throw new Error(`${label} must be a portable name without path separators.`);
  }
  return value;
}

function requireSafeTarget(value: string): string {
  return requireSafeName(value, "detected target");
}

function requirePortableRelativeRef(value: string): string {
  if (
    !value.trim() ||
    isAbsolute(value) ||
    posix.isAbsolute(value) ||
    win32.isAbsolute(value) ||
    value.split(/[\\/]+/).includes("..")
  ) {
    throw new Error(`Fragment ref must be a portable relative path: ${value}`);
  }
  return value;
}

async function resolveSafeFile(root: string, ref: string, label: string): Promise<string> {
  const rootPath = resolve(root);
  const candidate = resolve(rootPath, ref);
  assertInside(rootPath, candidate, label);
  const resolved = await realpath(candidate);
  assertInside(await realpath(rootPath), resolved, label);
  return resolved;
}

async function resolveSafeLiveInstructionPath(homeDir: string, path: string): Promise<string> {
  const lexicalHome = resolve(homeDir);
  const candidate = resolve(path);
  assertInside(lexicalHome, candidate, "live instruction path");
  const home = await realpath(lexicalHome);
  const resolved = await realpath(candidate);
  assertInside(home, resolved, "live instruction path");
  return resolved;
}

function assertInside(root: string, candidate: string, label: string): void {
  const relation = relative(root, candidate);
  if (relation === ".." || relation.split(/[\\/]+/)[0] === ".." || isAbsolute(relation)) {
    throw new Error(`${label} must remain inside ${root}.`);
  }
}

async function assertNoSymlinkedOutputAncestors(path: string): Promise<void> {
  let current = resolve(path);
  while (true) {
    try {
      const currentStat = await lstat(current);
      if (currentStat.isSymbolicLink() && !isTrustedSystemAlias(current)) {
        throw new Error(`Refusing symlinked output ancestor: ${current}`);
      }
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function isTrustedSystemAlias(path: string): boolean {
  return process.platform === "darwin" && (path === "/var" || path === "/tmp");
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "ENOENT");
}
