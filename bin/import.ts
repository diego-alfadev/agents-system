#!/usr/bin/env bun

import { dirname, join } from "node:path";
import { inspectImportableSource } from "../src/application/import-source";
import {
  commitModularizedAgentsProfile,
  planModularizeAgentsProfile,
  type ModularizeAgentsResult,
} from "../src/application/modularize-agents";
import { scanAgentSetup, type CapabilityCandidate } from "../src/application/scan-setup";
import { authorizeImportOwnershipOverride } from "../src/adapters/file-ownership-audit";
import type { ProfileCapabilityRef } from "../src/domain/profile";
import { resolveRuntimePaths, resolveUserPath } from "./runtime";

interface ImportArgs {
  name?: string;
  source?: string;
  out?: string;
  target?: string;
  dryRun: boolean;
  force: boolean;
  ownershipOverride?: string;
  overrideReason?: string;
  json: boolean;
}

const DEFAULT_PROFILE_NAME = "imported";

const IMPORT_USAGE = `Usage: gentlesmith import [name] [--source <path>] [--out <draft-dir>] [--target <name>] [--dry-run] [--json]
  name                default "${DEFAULT_PROFILE_NAME}"
  --source <path>     instructions file to import (default: the recommended scanned source)
  --out <draft-dir>   draft directory (default: .gentlesmith-v1-draft-<name>)
  --target <name>     include detected capabilities and preview guidance for one target
  --dry-run           preview without writing a draft or audit receipt
  --json              machine-readable summary
  --ownership-override <claim-id>@<sha256> --override-reason <reason>
                      explicit audited exception for generated sources`;

export async function runImport(args = process.argv.slice(3)): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(IMPORT_USAGE);
    return;
  }
  const parsed = parseImportArgs(args);
  const profileName = normalizeProfileName(parsed.name ?? DEFAULT_PROFILE_NAME);
  const explicitSourcePath = parsed.source ? resolveUserPath(parsed.source) : undefined;
  const scan = await scanAgentSetup({ extraPaths: explicitSourcePath ? [explicitSourcePath] : [] });
  const sourcePath = explicitSourcePath ?? recommendedSourcePath(scan);
  const outDir = resolveUserPath(parsed.out ?? `.gentlesmith-v1-draft-${slugify(profileName)}`);
  const targetName = parsed.target;
  const capabilities = targetName ? profileCapabilitiesForTarget(scan.capabilities, targetName) : [];

  const source = await inspectImportableSource({ scan, sourcePath });
  if (parsed.force) {
    throw new Error("--force cannot bypass import ownership. Use the claim-bound audited override shown by the command.");
  }
  const plan = await planModularizeAgentsProfile({
    sourcePath,
    outDir,
    profileName: slugify(profileName),
    targetName,
    capabilities,
  });
  const plannedSource = plan.writePlan.source;
  if (!plannedSource || plannedSource.path !== source.snapshot.path
    || plannedSource.sha256 !== source.snapshot.sha256
    || plannedSource.identityKey !== source.snapshot.identityKey) {
    throw new Error(`Import source changed between inspection and planning: ${sourcePath}`);
  }
  const hasOverride = Boolean(parsed.ownershipOverride || parsed.overrideReason);
  if (source.disposition === "safe" && hasOverride) {
    throw new Error("Ownership override was supplied for a source that does not require one.");
  }
  let receiptPath: string | undefined;
  if (source.disposition !== "safe") {
    if (!parsed.ownershipOverride || !parsed.overrideReason) {
      throw new Error([
        source.disposition === "generated"
          ? `Refusing to import generated agent output: ${sourcePath}`
          : `Refusing to import foreign-only managed agent output: ${sourcePath}`,
        "Review it, then rerun with:",
        `  --ownership-override ${source.claim!.claimId}@${source.snapshot.sha256}`,
        "  --override-reason \"why this generated source should be assimilated\"",
      ].join("\n"));
    }
    const paths = resolveRuntimePaths();
    const authorization = await authorizeImportOwnershipOverride({
      token: parsed.ownershipOverride,
      reason: parsed.overrideReason,
      claim: source.claim!,
      source: source.snapshot,
      auditRoot: join(paths.runtimeHome, "audit", "ownership-overrides"),
      trustedRoot: dirname(paths.runtimeHome),
      persist: !parsed.dryRun,
    });
    receiptPath = authorization.path;
  }
  const committed = parsed.dryRun ? plan.result : await commitModularizedAgentsProfile(plan);
  const result = receiptPath
    ? { ...committed, warnings: [...committed.warnings, `Ownership override receipt: ${receiptPath}`] }
    : committed;

  if (parsed.json) {
    console.log(JSON.stringify(importSummary(result), null, 2));
    return;
  }

  console.log(renderImportResult(result));
}

function parseImportArgs(args: string[]): ImportArgs {
  return {
    name: readFlag(args, "--name") ?? readPositionalName(args),
    source: readFlag(args, "--source") ?? readFlag(args, "--from-agents"),
    out: readFlag(args, "--out"),
    target: readFlag(args, "--target"),
    dryRun: args.includes("--dry-run"),
    force: args.includes("--force"),
    ownershipOverride: readOverrideFlag(args, "--ownership-override"),
    overrideReason: readOverrideFlag(args, "--override-reason"),
    json: args.includes("--json"),
  };
}

function recommendedSourcePath(scan: Awaited<ReturnType<typeof scanAgentSetup>>): string {
  const recommended = scan.candidates.find((candidate) => candidate.recommended && candidate.kind === "personal-system");
  if (!recommended) {
    throw new Error("No recommended personal/system agent instructions found. Run `gentlesmith scan` or pass `--source <path>`.");
  }
  return recommended.path;
}

function profileCapabilitiesForTarget(capabilities: CapabilityCandidate[], targetName: string): ProfileCapabilityRef[] {
  return capabilities
    .filter((capability) => capability.target === targetName)
    .filter((capability) => capability.kind === "mcp" || capability.kind === "hook")
    .map((capability) => ({
      id: slugify(`${capability.target}-${capability.kind}-${capability.id}`),
      type: capability.kind === "mcp" ? "mcp" : "hook",
      description: `Detected ${capability.kind} capability ${capability.id} for ${capability.target}.`,
      privacy: "private" as const,
      targets: [capability.target],
      overrides: {
        sourcePath: capability.sourcePath,
        detectedId: capability.id,
      },
    }));
}

function renderImportResult(result: ModularizeAgentsResult): string {
  const guidance = importGuidance(result);
  const lines = [
    result.wroteFiles ? "gentlesmith import draft written" : "gentlesmith import preview",
    `Profile: ${result.profileName}`,
    `Draft:   ${result.outDir}`,
    `Source:  ${result.sourcePath}`,
    "",
    "Artifacts:",
  ];

  for (const artifact of result.artifacts) {
    lines.push(`  + ${artifact.type.padEnd(14)} ${artifact.name} -> ${artifact.ref}`);
  }

  if (result.capabilities.length > 0) {
    lines.push("", "Capabilities:");
    for (const capability of result.capabilities) lines.push(`  + ${capability.type.padEnd(7)} ${capability.id}`);
  }

  if (result.skipped.length > 0) {
    lines.push("", "Skipped:");
    for (const skipped of result.skipped) lines.push(`  - ${skipped.title}: ${skipped.reason}`);
  }

  if (result.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of result.warnings) lines.push(`  ! ${warning}`);
  }

  lines.push(
    "",
    "Next:",
    `  ${guidance.nextCommands.inspect}`,
    `  ${guidance.nextCommands.exportReview}`,
    ...(guidance.nextCommands.previewTarget ? [`  ${guidance.nextCommands.previewTarget}`] : []),
    `  ${guidance.nextStep}`,
  );

  return lines.join("\n");
}

function importSummary(result: ModularizeAgentsResult) {
  return {
    profile: result.profileName,
    source: result.sourcePath,
    outDir: result.outDir,
    manifest: result.manifestPath,
    target: result.targetName ?? null,
    wroteFiles: result.wroteFiles,
    artifacts: result.artifacts,
    capabilities: result.capabilities,
    skipped: result.skipped,
    warnings: result.warnings,
    ...importGuidance(result),
  };
}

function importGuidance(result: ModularizeAgentsResult) {
  const manifest = quotePosixShellArg(result.manifestPath);
  const target = result.targetName ? quotePosixShellArg(result.targetName) : undefined;
  return {
    nextCommands: {
      inspect: `gentlesmith v1 inspect --profile ${manifest}`,
      ...(target ? { render: `gentlesmith v1 render --profile ${manifest} --target ${target}` } : {}),
      exportReview: `gentlesmith export --profile ${manifest}`,
      exportPublic: `gentlesmith export --profile ${manifest} --public`,
      ...(target ? { previewTarget: `gentlesmith v1 preview --profile ${manifest} --target ${target} --json` } : {}),
    },
    nextStep: target
      ? "Review the JSON preview for conflicts, then run its exact nextAction. Do not construct an apply command or rebind manually."
      : "Choose an installed target in managed-block/prepend mode, then preview this manifest for that target with --json. Review conflicts and run the preview's exact nextAction.",
  };
}

function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function readFlag(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  return args[index + 1];
}

const VALUE_FLAGS = new Set(["--name", "--source", "--from-agents", "--out", "--target", "--ownership-override", "--override-reason"]);

function readPositionalName(args: string[]): string | undefined {
  return args.find((arg, index) => !arg.startsWith("-") && !(index > 0 && VALUE_FLAGS.has(args[index - 1]!)));
}

function normalizeProfileName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("Profile name must not be empty.");
  return trimmed;
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || DEFAULT_PROFILE_NAME;
}

function readOverrideFlag(args: string[], flag: string): string | undefined {
  const matches = args.flatMap((arg, index) => arg === flag || arg.startsWith(`${flag}=`) ? [index] : []);
  if (matches.length === 0) return undefined;
  if (matches.length > 1) throw new Error(`${flag} must be supplied only once.`);
  const index = matches[0]!;
  const value = args[index] === flag ? args[index + 1] : args[index]!.slice(flag.length + 1);
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
  return value;
}
