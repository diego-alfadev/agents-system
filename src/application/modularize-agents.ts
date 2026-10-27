import {
  assimilateAgentsMarkdown,
  commitAssimilatedProfilePlan,
  planAssimilatedProfileBundle,
  type AssimilatedProfileBundle,
  type AssimilatedProfileWritePlan,
} from "../importers/profile-assimilator";
import type { ArtifactType, Privacy } from "../domain/artifact";
import type { ProfileCapabilityRef } from "../domain/profile";

export interface ModularizeAgentsInput {
  sourcePath: string;
  outDir: string;
  profileName?: string;
  targetName?: string;
  capabilities?: ProfileCapabilityRef[];
  dryRun?: boolean;
}

export interface ModularizedArtifactSummary {
  ref: string;
  path: string;
  type: ArtifactType;
  name: string;
  privacy: Privacy;
  exposure: "embed";
}

export interface ModularizeAgentsResult {
  profileName: string;
  sourcePath: string;
  outDir: string;
  manifestPath: string;
  targetName?: string;
  wroteFiles: boolean;
  artifacts: ModularizedArtifactSummary[];
  capabilities: ProfileCapabilityRef[];
  skipped: Array<{ title: string; disposition: string; reason: string }>;
  warnings: string[];
  nextCommands: {
    inspect: string;
    render: string;
    exportReview: string;
    exportPublic: string;
    addTarget?: string;
    bindTarget?: string;
    previewSync?: string;
    applySync?: string;
  };
}

export interface ModularizeAgentsPlan {
  bundle: AssimilatedProfileBundle;
  writePlan: AssimilatedProfileWritePlan;
  result: ModularizeAgentsResult;
}

export async function modularizeAgentsProfile(input: ModularizeAgentsInput): Promise<ModularizeAgentsResult> {
  const plan = await planModularizeAgentsProfile(input);
  return input.dryRun ? plan.result : commitModularizedAgentsProfile(plan);
}

export async function planModularizeAgentsProfile(
  input: ModularizeAgentsInput,
): Promise<ModularizeAgentsPlan> {
  const profileName = normalizeOptionalProfileName(input.profileName);
  const targetName = input.targetName;
  const bundle = await assimilateAgentsMarkdown({
    sourcePath: input.sourcePath,
    outDir: input.outDir,
    profileName,
    targetName,
    capabilities: input.capabilities,
  });

  const writePlan = planAssimilatedProfileBundle(bundle);
  return { bundle, writePlan, result: summarize(bundle, input, false) };
}

export async function commitModularizedAgentsProfile(
  plan: ModularizeAgentsPlan,
): Promise<ModularizeAgentsResult> {
  await commitAssimilatedProfilePlan(plan.writePlan);
  return { ...plan.result, wroteFiles: true };
}

function summarize(
  bundle: AssimilatedProfileBundle,
  input: ModularizeAgentsInput,
  wroteFiles: boolean,
): ModularizeAgentsResult {
  const targetName = input.targetName;
  return {
    profileName: bundle.manifest.name,
    sourcePath: input.sourcePath,
    outDir: input.outDir,
    manifestPath: bundle.manifestPath,
    targetName,
    wroteFiles,
    artifacts: bundle.artifacts.map((artifact) => ({
      ref: artifact.ref,
      path: artifact.path,
      type: artifact.document.frontmatter.type,
      name: artifact.document.frontmatter.name,
      privacy: artifact.document.frontmatter.privacy ?? "public",
      exposure: "embed",
    })),
    capabilities: bundle.manifest.capabilities ?? [],
    skipped: bundle.skipped,
    warnings: bundle.warnings,
    nextCommands: {
      inspect: `gentlesmith v1 inspect --profile ${bundle.manifestPath}`,
      render: targetName
        ? `gentlesmith v1 render --profile ${bundle.manifestPath} --target ${targetName}`
        : `gentlesmith v1 render --profile ${bundle.manifestPath} --target <target>`,
      exportReview: `gentlesmith export --profile ${bundle.manifestPath}`,
      exportPublic: `gentlesmith export --profile ${bundle.manifestPath} --public`,
      ...(targetName ? {
        addTarget: `gentlesmith target add ${targetName}`,
        bindTarget: `gentlesmith target set-profile ${targetName} ${bundle.manifestPath}`,
        previewSync: `gentlesmith sync --target ${targetName}`,
        applySync: `gentlesmith sync --target ${targetName} --apply`,
      } : {}),
    },
  };
}

function normalizeOptionalProfileName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) throw new Error("profileName must be a non-empty string when provided.");
  return trimmed;
}
