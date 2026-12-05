#!/usr/bin/env bun

import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { homedir } from "node:os";
import { renderManagedMarkdown } from "../src/adapters/markdown-managed-block";
import { loadProfileManifest } from "../src/domain/profile";
import { buildResourceGraph } from "../src/domain/resource-graph";
import { buildCapabilityMatrix } from "../src/domain/capability-matrix";
import { checkPublicExportPortability } from "../src/domain/validation";
import { catalogAgentsMarkdown } from "../src/importers/agents-cataloger";
import { modularizeAgentsProfile, type ModularizeAgentsResult } from "../src/application/modularize-agents";
import { detectCapabilities } from "../src/application/detect-capabilities";
import { discoverSkills } from "../src/application/discover-skills";
import { buildRehydrationPlan } from "../src/application/rehydration-plan";
import { collectLocalRehydrationEnvironment } from "../src/adapters/local-rehydration-environment";
import { compareProfileManifests, type ProfileComparisonReport } from "../src/application/profile-comparison";

export async function runProfileV1Command(args: string[]): Promise<string> {
  const [command, ...rest] = args;
  if (command === "render") return runRender(rest);
  if (command === "catalog-agents") return runCatalogAgents(rest);
  if (command === "inspect") return runInspect(rest);
  if (command === "assimilate") return runAssimilate(rest);
  if (command === "rehydrate") return runRehydrate(rest);
  if (command === "compare") return runCompare(rest);
  throw new Error(`Unknown profile v1 command: ${command ?? "(missing)"}`);
}

async function runCompare(args: string[]): Promise<string> {
  const referencePath = readRequiredFlag(args, "--reference");
  const candidatePath = readRequiredFlag(args, "--candidate");
  const report = await compareProfileManifests({ referencePath, candidatePath });
  if (args.includes("--json")) return `${JSON.stringify(report, null, 2)}\n`;
  return renderComparisonReport(report);
}

function renderComparisonReport(report: ProfileComparisonReport): string {
  const lines = [
    `Profile comparison: ${report.candidate} vs ${report.reference}`,
    `Status: ${report.status}`,
    "Scope: profile-contract equivalence; model behavior is not guaranteed.",
    `Coverage: ${report.summary.matched}/${report.summary.referenceResources} reference resources`,
    `Missing: ${report.summary.missing}  Changed: ${report.summary.changed}  Extra: ${report.summary.extra}`,
  ];

  if (report.missing.length > 0) {
    lines.push("", "Missing from candidate:");
    for (const resource of report.missing) lines.push(`- ${resource.kind} ${resource.id}${resource.type ? ` [${resource.type}]` : ""}`);
  }

  if (report.changed.length > 0) {
    lines.push("", "Changed resources:");
    for (const resource of report.changed) {
      lines.push(`- ${resource.kind} ${resource.id}`);
      for (const change of resource.changes) lines.push(`  ${change}`);
    }
  }

  if (report.extra.length > 0) {
    lines.push("", "Extra in candidate:");
    for (const resource of report.extra) lines.push(`- ${resource.kind} ${resource.id}${resource.type ? ` [${resource.type}]` : ""}`);
  }

  lines.push("");
  return lines.join("\n");
}

async function runRehydrate(args: string[]): Promise<string> {
  const profilePath = readRequiredFlag(args, "--profile");
  const homeDir = readFlag(args, "--home") ?? process.env.HOME ?? homedir();
  const profile = await loadProfileManifest(profilePath);
  const [capabilityResult, skills, environment] = await Promise.all([
    detectCapabilities({ homeDir }),
    discoverSkills(homeDir),
    collectLocalRehydrationEnvironment({
      profile,
      homeDir,
      pathEnv: readFlag(args, "--path") ?? process.env.PATH,
      env: args.includes("--clean-env") ? {} : process.env,
    }),
  ]);
  const plan = buildRehydrationPlan({
    profile,
    capabilities: capabilityResult.capabilities,
    skills,
    environment,
  });
  if (args.includes("--json")) return `${JSON.stringify(plan, null, 2)}\n`;

  const lines = [
    `Rehydration plan: ${plan.profile}`,
    "Mode: read-only",
    `Present: ${plan.summary.present}`,
    `Missing binary: ${plan.summary.missingBinary}`,
    `Missing config: ${plan.summary.missingConfig}`,
    `Requires secret: ${plan.summary.requiresSecret}`,
    `Externally managed: ${plan.summary.externallyManaged}`,
    `Unsupported: ${plan.summary.unsupported}`,
    "",
    "Actions:",
  ];
  for (const action of plan.actions) {
    lines.push(`- ${action.action}: ${action.subject} (${action.resources.length} resource target(s))`);
    if (action.recipeIds.length > 0) lines.push(`  recipes: ${action.recipeIds.join(", ")}`);
  }
  if (plan.actions.length === 0) lines.push("- none; every declared resource is present");
  lines.push(
    "",
    "Resources:",
  );
  for (const item of plan.items) {
    lines.push(`- ${item.kind} ${item.id} -> ${item.target}: ${item.status} (${item.action})`);
    for (const blocker of item.blockers) lines.push(`  blocker: ${renderRehydrationBlocker(blocker)}`);
    if (item.recipe) lines.push(`  recipe: ${item.recipe.id} (declarative, not executed)`);
  }
  if (plan.items.length === 0) lines.push("- none declared");
  lines.push("", "No installers or target configs were executed.", "");
  return lines.join("\n");
}

function renderRehydrationBlocker(blocker: import("../src/application/rehydration-plan").RehydrationBlocker): string {
  switch (blocker.kind) {
    case "binary": return `binary ${blocker.name}`;
    case "configuration": return `target configuration ${blocker.target}`;
    case "environment": return `${blocker.secret ? "secret" : "environment variable"} ${blocker.name}`;
    case "local-path": return `local path ${blocker.path}`;
    case "external-manager": return `external manager ${blocker.provider ?? "unknown"}`;
    case "adapter": return `unsupported adapter for ${blocker.target}`;
  }
}

async function runRender(args: string[]): Promise<string> {
  const profilePath = readRequiredFlag(args, "--profile");
  const targetName = readRequiredFlag(args, "--target");
  const profile = await loadProfileManifest(profilePath);
  const graph = await buildResourceGraph(profile, { baseDir: dirname(profilePath) });
  const target = profile.targets?.[targetName];

  if (!target) throw new Error(`Target not declared in profile: ${targetName}`);
  if (target.adapter !== "markdown-managed-block") {
    throw new Error(`Unsupported v1 adapter: ${target.adapter}`);
  }

  return renderManagedMarkdown({ graph, targetName }).content;
}

async function runCatalogAgents(args: string[]): Promise<string> {
  const sourcePath = readRequiredFlag(args, "--source");
  const source = await readFile(sourcePath, "utf8");
  const catalog = catalogAgentsMarkdown(source);

  if (args.includes("--json")) return `${JSON.stringify(catalog, null, 2)}\n`;

  const lines = ["# AGENTS.md Catalog", ""];
  for (const artifact of catalog.artifacts) {
    lines.push(`- ${artifact.frontmatter.type}: ${artifact.frontmatter.name} — ${artifact.frontmatter.description}`);
  }
  if (catalog.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const warning of catalog.warnings) lines.push(`- ${warning}`);
  }
  return `${lines.join("\n")}\n`;
}

async function runAssimilate(args: string[]): Promise<string> {
  const sourcePath = readRequiredFlag(args, "--source");
  const outDir = readRequiredFlag(args, "--out");
  const profileName = readFlag(args, "--name");
  const targetName = readFlag(args, "--target");
  const result = await modularizeAgentsProfile({
    sourcePath,
    outDir,
    profileName,
    targetName,
    dryRun: args.includes("--dry-run"),
  });

  return args.includes("--json") ? `${JSON.stringify(assimilateSummary(result), null, 2)}\n` : renderAssimilateSummary(result);
}

function assimilateSummary(result: ModularizeAgentsResult) {
  return {
    profile: result.profileName,
    manifest: result.manifestPath,
    artifacts: result.artifacts,
    skipped: result.skipped,
    warnings: result.warnings,
  };
}

function renderAssimilateSummary(result: ModularizeAgentsResult): string {
  const lines = [
    result.wroteFiles ? "Profile assimilated." : "Profile assimilation preview.",
    `Profile: ${result.profileName}`,
    `Manifest: ${result.manifestPath}`,
    "",
    "Artifacts:",
  ];

  for (const artifact of result.artifacts) {
    lines.push(`- ${artifact.type}: ${artifact.name} -> ${artifact.ref}`);
  }

  if (result.skipped.length > 0) {
    lines.push("", "Skipped:");
    for (const skipped of result.skipped) lines.push(`- ${skipped.title}: ${skipped.reason}`);
  }

  if (result.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of result.warnings) lines.push(`- ${warning}`);
  }

  return `${lines.join("\n")}\n`;
}

async function runInspect(args: string[]): Promise<string> {
  const profilePath = readRequiredFlag(args, "--profile");
  const profile = await loadProfileManifest(profilePath);
  const graph = await buildResourceGraph(profile, { baseDir: dirname(profilePath) });
  const portability = checkPublicExportPortability(graph);
  const summary = {
    profile: {
      name: graph.profile.name,
      description: graph.profile.description,
      targets: graph.profile.targets ? Object.keys(graph.profile.targets).sort() : [],
    },
    capabilities: graph.capabilities.map((capability) => ({
      id: capability.id,
      type: capability.type,
      privacy: capability.privacy ?? "public",
      description: capability.description,
      env: capability.env ?? [],
      localPaths: capability.localPaths ?? [],
      targets: capability.targets ?? [],
      overrides: capability.overrides ?? {},
    })),
    skills: graph.skills.map((skill) => ({
      id: skill.id,
      description: skill.description,
      provider: skill.provider,
      ownership: skill.ownership,
      portability: skill.portability,
      privacy: skill.privacy ?? "public",
      targets: skill.targets ?? [],
      overrides: skill.overrides ?? {},
    })),
    capabilityMatrix: buildCapabilityMatrix(graph.profile),
    environment: graph.capabilities.flatMap((capability) => (capability.env ?? []).map((env) => ({
      capability: capability.id,
      name: env.name,
      required: env.required ?? true,
      secret: env.secret ?? false,
      description: env.description,
    }))),
    localPaths: graph.capabilities.flatMap((capability) => (capability.localPaths ?? []).map((localPath) => ({
      capability: capability.id,
      path: localPath.path,
      required: localPath.required ?? true,
      description: localPath.description,
    }))),
    nodes: graph.nodes.map((node) => ({
      id: node.id,
      ref: node.ref,
      type: node.artifact.type,
      exposure: node.exposure,
      privacy: node.artifact.privacy ?? "public",
      description: node.artifact.description,
      requires: node.artifact.requires ?? {},
      overrides: node.overrides ?? {},
    })),
    edges: graph.edges,
    portability,
    warnings: graph.warnings,
  };

  if (args.includes("--json")) return `${JSON.stringify(summary, null, 2)}\n`;

  const lines = [
    `Profile: ${summary.profile.name}`,
    summary.profile.description ? `Description: ${summary.profile.description}` : undefined,
    `Targets: ${summary.profile.targets.length > 0 ? summary.profile.targets.join(", ") : "(none)"}`,
    `Portability: ${portability.exportable ? "public-exportable" : "blocked for public export"}`,
    "",
    "Artifacts:",
  ].filter((line): line is string => line !== undefined);

  for (const node of summary.nodes) {
    lines.push(`- ${node.id} [${node.type}] exposure=${node.exposure} privacy=${node.privacy}`);
  }

  if (summary.capabilities.length > 0) {
    lines.push("", "Capabilities:");
    for (const capability of summary.capabilities) {
      lines.push(`- ${capability.id} [${capability.type}] privacy=${capability.privacy}`);
      for (const env of capability.env) {
        const flags = [env.required ? "required" : "optional", env.secret ? "secret-ref" : "env-ref"].join(", ");
        lines.push(`  env ${env.name} (${flags})`);
      }
      for (const localPath of capability.localPaths) {
        const flags = localPath.required ? "required" : "optional";
        lines.push(`  path ${localPath.path} (${flags}, local-only)`);
      }
    }
  }

  if (summary.skills.length > 0) {
    lines.push("", "External skills:");
    for (const skill of summary.skills) {
      lines.push(`- ${skill.id} privacy=${skill.privacy} ownership=${skill.ownership ?? "external"}${skill.provider ? ` provider=${skill.provider}` : ""}`);
    }
  }

  if (summary.capabilityMatrix.length > 0) {
    lines.push("", "Capability target matrix:");
    for (const cell of summary.capabilityMatrix) {
      lines.push(`- ${cell.target}: ${cell.capability} [${cell.type}] ${cell.level}`);
    }
  }

  if (portability.issues.length > 0) {
    lines.push("", "Portability issues:");
    for (const issue of portability.issues) {
      lines.push(`- ${issue.kind}: ${issue.artifact} (${issue.privacy}) ${issue.path}`);
    }
  }

  if (summary.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of summary.warnings) lines.push(`- ${warning}`);
  }

  return `${lines.join("\n")}\n`;
}

function readRequiredFlag(args: string[], flag: string): string {
  const value = readFlag(args, flag);
  if (!value) throw new Error(`Missing required flag: ${flag}`);
  return value;
}

function readFlag(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  return args[index + 1];
}
