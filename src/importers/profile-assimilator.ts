import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, mkdir, open } from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { stringify as stringifyYAML } from "yaml";
import type { ArtifactDocument, ArtifactType } from "../domain/artifact";
import { inspectManagedRegions } from "../domain/managed-regions";
import type { OwnershipClaim } from "../domain/ownership";
import type { ProfileCapabilityRef, ProfileManifestV1 } from "../domain/profile";
import {
  readStableImportSource,
  verifyImportSourceSnapshot,
  type ImportSourceSnapshot,
} from "../adapters/import-source-file";
import { catalogAgentsMarkdown } from "./agents-cataloger";

export interface AssimilateAgentsOptions {
  sourcePath: string;
  outDir: string;
  profileName?: string;
  targetName?: string;
  capabilities?: ProfileCapabilityRef[];
}

export interface AssimilatedArtifact {
  ref: string;
  path: string;
  document: ArtifactDocument;
  content: string;
}

export interface AssimilatedProfileBundle {
  source?: ImportSourceSnapshot;
  manifest: ProfileManifestV1;
  manifestPath: string;
  manifestContent: string;
  artifacts: AssimilatedArtifact[];
  skipped: Array<{ title: string; disposition: string; reason: string }>;
  warnings: string[];
}

export interface AssimilatedProfileWriteIntent {
  path: string;
  content: string;
  sha256: string;
  claim: OwnershipClaim;
}

export interface AssimilatedProfileWritePlan {
  bundle: AssimilatedProfileBundle;
  source?: ImportSourceSnapshot;
  writes: readonly AssimilatedProfileWriteIntent[];
}

export async function assimilateAgentsMarkdown(
  options: AssimilateAgentsOptions,
): Promise<AssimilatedProfileBundle> {
  const { content: source, snapshot } = await readStableImportSource(options.sourcePath);
  const inspection = inspectManagedRegions(source);
  if (inspection.classification === "malformed") {
    const details = inspection.diagnostics
      .map(({ code, line, column }) => `${code} at ${line}:${column}`)
      .join(", ");
    throw new Error(`Refusing to assimilate malformed managed regions from ${options.sourcePath}: ${details}`);
  }
  const catalog = catalogAgentsMarkdown(source);
  if (catalog.artifacts.length === 0) {
    throw new Error(`No AGENTS.md sections found to assimilate: ${options.sourcePath}`);
  }

  const profileName = options.profileName ?? defaultProfileName(options.sourcePath);
  const targetName = options.targetName;
  const artifacts = catalog.artifacts.map((document) => {
    const ref = artifactRef(document.frontmatter.type, document.frontmatter.name);
    return {
      ref,
      path: join(options.outDir, ref),
      document: {
        ...document,
        ref,
      },
      content: renderArtifactDocument({ ...document, ref }),
    } satisfies AssimilatedArtifact;
  });

  const manifest: ProfileManifestV1 = {
    schemaVersion: 1,
    name: profileName,
    description: `Assimilated profile from ${basename(options.sourcePath)}.`,
    artifacts: artifacts.map((artifact) => ({
      ref: artifact.ref,
      exposure: "embed",
    })),
    ...(options.capabilities && options.capabilities.length > 0 ? { capabilities: options.capabilities } : {}),
    ...(targetName ? {
      targets: {
        [targetName]: {
          adapter: "markdown-managed-block",
        },
      },
    } : {}),
  };

  return {
    source: snapshot,
    manifest,
    manifestPath: join(options.outDir, "gentlesmith.profile.yaml"),
    manifestContent: stringifyProfileManifest(manifest),
    artifacts,
    skipped: catalog.skipped,
    warnings: catalog.warnings,
  };
}

export function planAssimilatedProfileBundle(
  bundle: AssimilatedProfileBundle,
): AssimilatedProfileWritePlan {
  const entries = [
    { path: bundle.manifestPath, content: bundle.manifestContent },
    ...bundle.artifacts.map(({ path, content }) => ({ path, content })),
  ];
  return {
    bundle,
    source: bundle.source,
    writes: entries.map((entry, index) => ({
      ...entry,
      sha256: createHash("sha256").update(entry.content).digest("hex"),
      claim: {
        claimId: `import-output:${index}`,
        ownerId: "gentlesmith",
        resourceId: entry.path,
        ancestorResourceIds: [`directory:${dirname(bundle.manifestPath)}`],
        mode: "whole-file",
      },
    })),
  };
}

export async function commitAssimilatedProfilePlan(
  plan: AssimilatedProfileWritePlan,
): Promise<void> {
  const writes = plan.writes.map(({ path, content, sha256 }) => ({ path, content, sha256 }));
  const rootDir = dirname(plan.bundle.manifestPath);
  for (const write of writes) {
    const actualHash = createHash("sha256").update(write.content).digest("hex");
    if (actualHash !== write.sha256) {
      throw new Error(`Import plan content changed after planning: ${write.path}`);
    }
  }

  if (plan.source) await verifyImportSourceSnapshot(plan.source);
  const targets = writes.map(({ path }) => path);
  const existing = [];
  for (const target of targets) {
    if (await pathExistsEvenDangling(target)) existing.push(target);
  }
  if (existing.length > 0) {
    throw new Error(`Refusing to overwrite existing profile files: ${existing.join(", ")}`);
  }

  for (const target of targets) await assertNoSymlinkAncestors(rootDir, target);

  await mkdir(rootDir, { recursive: true });
  for (const write of writes) {
    await mkdir(dirname(write.path), { recursive: true });
  }

  for (const write of writes) {
    await writeFileNew(write.path, write.content);
  }
}

export async function writeAssimilatedProfileBundle(bundle: AssimilatedProfileBundle): Promise<void> {
  await commitAssimilatedProfilePlan(planAssimilatedProfileBundle(bundle));
}

async function assertNoSymlinkAncestors(rootDir: string, targetPath: string): Promise<void> {
  const root = resolve(rootDir);
  const target = resolve(targetPath);
  const rootToTargetDir = relative(root, dirname(target));
  if (rootToTargetDir.startsWith("..") || rootToTargetDir === ".." || posix.isAbsolute(rootToTargetDir)) {
    throw new Error(`Refusing to write outside profile bundle directory: ${targetPath}`);
  }

  const segments = rootToTargetDir ? rootToTargetDir.split(/[\\/]+/).filter(Boolean) : [];
  let current = root;
  await assertExistingDirectoryIsReal(current);
  for (const segment of segments) {
    current = join(current, segment);
    const exists = await pathExistsEvenDangling(current);
    if (!exists) return;
    await assertExistingDirectoryIsReal(current);
  }
}

async function assertExistingDirectoryIsReal(path: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error(`Refusing to write through symlinked profile bundle directory: ${path}`);
    if (!stat.isDirectory()) throw new Error(`Profile bundle path is not a directory: ${path}`);
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: string }).code === "ENOENT") return;
    throw err;
  }
}

async function pathExistsEvenDangling(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: string }).code === "ENOENT") return false;
    throw err;
  }
}

async function writeFileNew(path: string, content: string): Promise<void> {
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

function stringifyProfileManifest(manifest: ProfileManifestV1): string {
  return stringifyYAML(manifest, { lineWidth: 0 });
}

function renderArtifactDocument(document: ArtifactDocument): string {
  return `---\n${stringifyYAML(document.frontmatter, { lineWidth: 0 }).trim()}\n---\n\n${document.body.trim()}\n`;
}

function artifactRef(type: ArtifactType, name: string): string {
  return posix.join("artifacts", artifactTypeFolder(type), `${name}.md`);
}

function artifactTypeFolder(type: ArtifactType): string {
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

function defaultProfileName(sourcePath: string): string {
  const parentName = slugify(basename(dirname(sourcePath)));
  return parentName ? `${parentName}-profile` : "agents-profile";
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
