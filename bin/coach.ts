#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { confirm, input } from "@inquirer/prompts";
import {
  buildCleanupPlan,
  runCleanupCoach,
  type CleanupCoachResult,
  type CleanupPlan,
} from "../src/application/coach-cleanup";
import {
  AssessmentProposalError,
  IncompleteAssessmentProposalError,
  buildHarnessAssessmentPrompt,
  runHarnessAssessment,
  writeAssessmentBundle,
  writeFailedAssessmentBundle,
  type AssessmentIntent,
} from "../src/application/harness-assessment";
import { scanAgentSetup } from "../src/application/scan-setup";
import type { ScanSetupResult } from "../src/application/scan-setup";
import {
  assessmentEvidenceNeedsRefresh,
  collectAssessmentEnvironmentEvidence,
  type AssessmentEnvironmentEvidence,
} from "../src/application/assessment-evidence";
import {
  createCliGenerationEngine,
  isEngineId,
  listCliGenerationEngines,
} from "../src/adapters/cli-generation-engine";
import { probeGenerationEngine, type AgentProposal } from "../src/application/generation-engine";
import {
  evaluateAssistedTaskRisk,
  resolveGenerationSelection,
  type GenerationSelection,
} from "../src/application/engine-profile";
import { createProfileDraftFromAssessment } from "../src/application/profile-draft";
import {
  applyProfileMigration,
  retireManualClaudePersona,
  rollbackProfileMigration,
} from "../src/application/profile-migration";
import { loadEngineProfile } from "../src/adapters/file-engine-profile-store";
import { configureEngineProfile } from "./engine";
import {
  PACKAGE_ROOT,
  loadInstalledTarget,
  resolveRuntimePaths,
  resolveUserPath,
} from "./runtime";

export async function runCoach(args = process.argv.slice(3)): Promise<void> {
  const subcommand = args[0]?.startsWith("-") ? undefined : args[0];
  if (!subcommand || subcommand === "cleanup") {
    if (args.includes("--engines")) {
      console.log(renderEngineList());
      return;
    }

    const scan = await scanAgentSetup();
    const engineValue = readFlag(args, "--engine");
    if (args.includes("--engine") && !engineValue) {
      throw new Error("Missing value for --engine. Use one of: codex, claude, gemini, opencode.");
    }
    if (engineValue && !isEngineId(engineValue)) {
      throw new Error(`Unknown engine: ${engineValue}. Use one of: codex, claude, gemini, opencode.`);
    }
    const useAssistant = Boolean(engineValue || readFlag(args, "--model") || args.includes("--assistant"));
    const selection = useAssistant
      ? await resolveConfiguredSelection(args, { allowOnboarding: process.stdin.isTTY })
      : undefined;
    const result = selection
      ? await runCleanupCoach(
        scan,
        createCliGenerationEngine(selection.engine),
        generationOptions(args, selection.model),
      )
      : undefined;
    const plan = result?.plan ?? buildCleanupPlan(scan);
    const outPath = readFlag(args, "--out");
    if (outPath) {
      const resolved = resolveUserPath(outPath);
      const content = result
        ? renderCleanupResult(result, { includePrompt: true })
        : renderCleanupPlan(plan, { includePrompt: true });
      await writeFile(resolved, content + "\n", "utf8");
      console.log(`Wrote coach ${result ? "proposal" : "handoff"}: ${resolved}`);
      return;
    }
    if (args.includes("--json")) {
      console.log(JSON.stringify(result ?? plan, null, 2));
      return;
    }
    console.log(
      result
        ? renderCleanupResult(result, { includePrompt: args.includes("--prompt") })
        : renderCleanupPlan(plan, { includePrompt: args.includes("--prompt") }),
    );
    return;
  }
  if (subcommand === "assess") {
    await runAssessmentCommand(args);
    return;
  }
  if (subcommand === "draft") {
    await runDraftCommand(args);
    return;
  }
  if (subcommand === "migrate") {
    await runMigrationCommand(args);
    return;
  }
  if (subcommand === "retire-persona") {
    await runManualPersonaRetirement(args);
    return;
  }
  if (subcommand === "rollback") {
    await runRollbackCommand(args);
    return;
  }

  throw new Error(
    `Unknown coach command: ${subcommand}. Try \`gentlesmith coach cleanup\`, \`gentlesmith coach assess\`, \`gentlesmith coach draft\`, `
      + "`gentlesmith coach migrate`, `gentlesmith coach retire-persona`, or `gentlesmith coach rollback`.",
  );
}

function readFlag(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("-") ? value : undefined;
}

function readRepeatedFlag(args: string[], flag: string): string[] {
  return args.flatMap((arg, index) => arg === flag ? [args[index + 1]] : [])
    .filter((value): value is string => Boolean(value && !value.startsWith("-")));
}

async function runDraftCommand(args: string[]): Promise<void> {
  const assessmentDir = requiredFlag(args, "--from");
  const requestedName = readFlag(args, "--name");
  const profileName = readFlag(args, "--profile") ?? requestedName;
  if (!profileName) throw new Error("Draft requires --name or a legacy --profile.");
  const draftName = requestedName ?? profileName;
  const outDir = requiredFlag(args, "--out");
  const paths = resolveRuntimePaths();
  const result = await createProfileDraftFromAssessment({
    assessmentDir: resolve(resolveUserPath(assessmentDir)),
    profileName,
    draftName,
    outDir: resolve(resolveUserPath(outDir)),
    runtimeHome: paths.runtimeHome,
    packageRoot: PACKAGE_ROOT,
    dryRun: args.includes("--dry-run"),
  });

  console.log(result.wroteFiles ? `${titleCase(draftName)} draft ready for review.` : `${titleCase(draftName)} draft preview.`);
  console.log(`Draft source: ${result.draftSource}`);
  console.log(`Manifest: ${result.manifestPath}`);
  console.log(`Artifacts: ${result.artifacts.length}`);
  console.log(`Profile capabilities: ${result.capabilities.length}`);
  console.log(`Detected capabilities awaiting review: ${result.unassignedCapabilities.length}`);
  if (result.personaReview.length > 0) {
    const aligned = result.personaReview.filter((item) => item.status === "aligned").length;
    const conflicts = result.personaReview.filter((item) => item.status === "conflict").length;
    const missing = result.personaReview.filter((item) => item.status === "missing-desired").length;
    console.log(`Persona alignment: ${aligned} aligned · ${conflicts} conflict · ${missing} missing Jarvis`);
    const blocked = result.migrationReadiness.filter((item) => item.status === "blocked-persona-ownership").length;
    if (blocked > 0) {
      console.log(`Migration safety: ${blocked} target(s) blocked until persona ownership is resolved`);
    }
  }
  if (result.previews.length > 0) {
    console.log("Target previews:");
    for (const preview of result.previews) console.log(`  ${preview.target}: ${preview.path}`);
  }
  if (result.migrationPreviews.length > 0) {
    console.log(`Ownership-safe migration previews: ${result.migrationPreviews.length}`);
  }
  console.log("No live agent files were changed.");
}

async function runMigrationCommand(args: string[]): Promise<void> {
  if (args.includes("--retire-orphaned-region")) {
    // Re-enabling needs more than an audited digest: the managed-region branch of
    // planSynthesizedProfileMigration emits no operations and apply never compares expectedPersonaProofSha.
    throw new Error("--retire-orphaned-region is unavailable until a gentle-ai binary has been audited for persona retirement. No files were changed.");
  }
  const draftDir = resolve(resolveUserPath(requiredFlag(args, "--from")));
  const target = requiredFlag(args, "--target");
  const apply = args.includes("--apply");
  const retireSections = readRepeatedFlag(args, "--retire-section");
  if (retireSections.length !== args.filter((arg) => arg === "--retire-section").length) {
    throw new Error("Missing value for --retire-section.");
  }
  const retireMarkedPersona = readFlag(args, "--retire-marked-persona");
  if (args.filter((arg) => arg === "--retire-marked-persona").length > 1) {
    throw new Error("--retire-marked-persona accepts exactly one selected region.");
  }
  if (args.includes("--retire-marked-persona") && !retireMarkedPersona) {
    throw new Error("Missing value for --retire-marked-persona.");
  }
  const paths = resolveRuntimePaths();
  const result = await applyProfileMigration({
    draftDir,
    target,
    runtimeHome: paths.runtimeHome,
    packageRoot: paths.packageRoot,
    homeDir: homedir(),
    apply,
    retireSections,
    retireMarkedPersona,
    expectedPreviewSha: readFlag(args, "--expect-preview-sha"),
    expectedOperationSha: readFlag(args, "--expect-operation-sha"),
    expectedSourceSha: readFlag(args, "--expect-source-sha"),
    expectedRetirementSha: readFlag(args, "--confirm-retirement-sha"),
    expectedPersonaProofSha: readFlag(args, "--expect-persona-proof-sha"),
    expectedManualMarkedPersonaSha: readFlag(args, "--confirm-marked-persona-sha"),
    loadInstalledTarget: async (name) => {
      const installed = await loadInstalledTarget(paths, name);
      return installed
        ? {
            name: installed.name,
            path: installed.path,
            agent: installed.spec.agent,
            profile: installed.spec.profile,
            destination: installed.spec.destination,
            mode: installed.spec.mode,
            enabled: installed.spec.enabled,
          }
        : null;
    },
  });

  console.log(
    result.applied
      ? `Migration applied for ${target}.`
      : apply && !result.changed
        ? `No migration changes for ${target}.`
        : `Migration preview for ${target}.`,
  );
  console.log(`Source:  ${result.sourcePath}`);
  console.log(`Preview: ${result.previewPath}`);
  if (result.retiredHeadings?.length) {
    console.log(`Retired sections: ${result.retiredHeadings.join(", ")}`);
  }
  if (result.retiredManagedRegions?.length) {
    console.log(`Stale/orphaned managed regions: ${result.retiredManagedRegions.join(", ")}`);
  }
  if (result.manualMarkedPersonaSha256) {
    console.log("Manual selected region: gentle-ai:persona (no manager ownership claim).");
    console.log("Warning: Gentle AI may recreate this region on a future update.");
    console.log(`Marked persona confirmation SHA-256: ${result.manualMarkedPersonaSha256}`);
    const selected = result.manualMarkedPersonaPreview;
    if (selected) {
      console.log(`Exact deleted bytes SHA-256: ${selected.sha256}`);
      try {
        console.log(`Exact deleted bytes (UTF-8 JSON): ${JSON.stringify(new TextDecoder("utf-8", { fatal: true }).decode(selected.bytes))}`);
      } catch {
        console.log(`Exact deleted bytes (base64): ${Buffer.from(selected.bytes).toString("base64")}`);
      }
    }
  }
  if (result.operationSha256) console.log(`Operation SHA-256: ${result.operationSha256}`);
  if (result.previewSha256) console.log(`Preview SHA-256: ${result.previewSha256}`);
  if (result.sourceSha256) console.log(`Source SHA-256: ${result.sourceSha256}`);
  if (result.retirementSha256) console.log(`Selected retirement SHA-256: ${result.retirementSha256}`);
  for (const section of result.retiredSectionPreviews ?? []) {
    console.log(`\nSelected section to delete: ${section.heading}`);
    console.log(`  Deleted bytes SHA-256: ${section.sha256}`);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      console.log(`  Exact deleted bytes (UTF-8 JSON): ${JSON.stringify(decoder.decode(section.bytes))}`);
    } catch {
      console.log(`  Exact deleted bytes (base64): ${Buffer.from(section.bytes).toString("base64")}`);
    }
  }
  if (result.previewContent === undefined && result.previewBytes) {
    console.log(`Final migration preview (base64; exact bytes are in the preview file): ${Buffer.from(result.previewBytes).toString("base64")}`);
  }
  if (result.previewContent) {
    console.log("\nFinal migration preview:\n");
    console.log(result.previewContent.trimEnd());
  }
  if (result.applied) {
    console.log(`Backup: ${result.backupPath}`);
    console.log(`Transaction: ${result.transactionId}`);
    console.log(
      `Rollback preview: gentlesmith coach rollback --transaction ${result.transactionId}`,
    );
  } else if (result.changed) {
    console.log("No live agent files were changed.");
    const retirementFlags = retireSections
      .map((heading) => ` --retire-section ${shellQuote(heading)}`)
      .join("");
    const previewShaFlag = result.previewSha256
      ? ` --expect-preview-sha ${result.previewSha256}`
      : "";
    const sourceShaFlag = (retireSections.length > 0 || retireMarkedPersona) && result.sourceSha256
      ? ` --expect-source-sha ${result.sourceSha256}` : "";
    const retirementShaFlag = retireSections.length > 0 && result.retirementSha256
      ? ` --confirm-retirement-sha ${result.retirementSha256}` : "";
    const manualMarkedPersonaFlags = retireMarkedPersona && result.manualMarkedPersonaSha256
      ? ` --retire-marked-persona ${shellQuote(retireMarkedPersona)} --confirm-marked-persona-sha ${result.manualMarkedPersonaSha256}`
      : "";
    console.log(
      `Apply after review: gentlesmith coach migrate --from ${shellQuote(draftDir)} --target ${shellQuote(target)} --apply${previewShaFlag} --expect-operation-sha ${result.operationSha256}${sourceShaFlag}${retirementShaFlag}${retirementFlags}${manualMarkedPersonaFlags}`,
    );
  } else {
    console.log("No live agent files were changed.");
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function runManualPersonaRetirement(args: string[]): Promise<void> {
  const valueFlags = new Set(["--select", "--expect-source-sha", "--expect-preview-sha", "--confirm-selected-sha"]);
  const seen = new Set<string>();
  for (let index = 1; index < args.length; index++) {
    const flag = args[index]!;
    if (!valueFlags.has(flag) && flag !== "--apply") {
      throw new Error(`retire-persona does not accept ${flag}.`);
    }
    if (seen.has(flag)) throw new Error(`retire-persona accepts ${flag} only once.`);
    seen.add(flag);
    if (valueFlags.has(flag)) {
      if (!args[index + 1] || args[index + 1]!.startsWith("--")) {
        throw new Error(`retire-persona requires a value for ${flag}.`);
      }
      index++;
    }
  }
  const selectedRegion = requiredFlag(args, "--select");
  const apply = args.includes("--apply");
  const paths = resolveRuntimePaths();
  const result = await retireManualClaudePersona({
    homeDir: homedir(), runtimeHome: paths.runtimeHome, selectedRegion, apply,
    expectedSourceSha: readFlag(args, "--expect-source-sha"),
    expectedPreviewSha: readFlag(args, "--expect-preview-sha"),
    expectedSelectedSha: readFlag(args, "--confirm-selected-sha"),
  });
  console.log(result.applied ? "Manual Claude persona retirement applied."
    : result.changed ? "Manual Claude persona retirement preview." : "Manual Claude persona retirement already applied.");
  console.log(`Source: ${result.sourcePath}`);
  console.log(`Preview: ${result.previewPath}`);
  console.log(`Source SHA-256: ${result.sourceSha256}`);
  console.log(`Selected persona confirmation SHA-256: ${result.selectedSha256}`);
  console.log(`Final preview SHA-256: ${result.previewSha256}`);
  console.log("Manual selection only; no manager ownership or stale-state claim.");
  console.log("Warning: Gentle AI may recreate this region on a future update.");
  if (result.selectedBytes) {
    console.log(`Exact deleted bytes SHA-256: ${createHash("sha256").update(result.selectedBytes).digest("hex")}`);
    try {
      console.log(`Exact deleted bytes (UTF-8 JSON): ${JSON.stringify(new TextDecoder("utf-8", { fatal: true }).decode(result.selectedBytes))}`);
    } catch {
      console.log(`Exact deleted bytes (base64): ${Buffer.from(result.selectedBytes).toString("base64")}`);
    }
  }
  if (!apply) {
    console.log("No live agent files were changed.");
    console.log("Final document preview (review the preview file for exact bytes):");
    console.log(new TextDecoder("utf-8").decode(result.previewBytes));
    console.log(`Apply after review: gentlesmith coach retire-persona --select gentle-ai:persona --apply` +
      ` --expect-source-sha ${result.sourceSha256} --expect-preview-sha ${result.previewSha256}` +
      ` --confirm-selected-sha ${result.selectedSha256}`);
  } else if (result.applied) {
    console.log(`Backup: ${result.backupPath}`);
    console.log(`Transaction: ${result.transactionId}`);
    console.log(`Rollback preview: gentlesmith coach rollback --transaction ${result.transactionId}`);
  }
}

async function runRollbackCommand(args: string[]): Promise<void> {
  const transactionId = requiredFlag(args, "--transaction");
  const apply = args.includes("--apply");
  const result = await rollbackProfileMigration({
    transactionId,
    runtimeHome: resolveRuntimePaths().runtimeHome,
    homeDir: homedir(),
    apply,
  });

  console.log(apply ? `Rollback applied for ${result.target}.` : `Rollback preview for ${result.target}.`);
  console.log(`Source: ${result.sourcePath}`);
  console.log(`Backup: ${result.backupPath}`);
  if (!result.rolledBack) {
    console.log("No live agent files were changed.");
    console.log(
      `Apply rollback: gentlesmith coach rollback --transaction ${transactionId} --apply`,
    );
  }
}

function requiredFlag(args: string[], flag: string): string {
  const value = readFlag(args, flag);
  if (!value) throw new Error(`Missing required flag: ${flag}`);
  return value;
}

function titleCase(value: string): string {
  return value.length > 0 ? `${value[0].toUpperCase()}${value.slice(1)}` : value;
}

async function runAssessmentCommand(args: string[]): Promise<void> {
  const selection = await resolveConfiguredSelection(args, { allowOnboarding: process.stdin.isTTY });
  const engineId = selection.engine;
  const sourceBundle = readFlag(args, "--from");
  if (sourceBundle) {
    const conflicting = ["--current", "--goal", "--boundary", "--profiles", "--no-profiles"]
      .filter((flag) => args.includes(flag));
    if (conflicting.length > 0) {
      throw new Error(`--from reuses the saved intent; remove ${conflicting.join(", ")} or run a fresh assessment.`);
    }
  }
  const assessmentInput = sourceBundle
    ? await loadAssessmentContext(sourceBundle)
    : await collectFreshAssessmentInput(args);
  const { intent, scan, environmentEvidence } = assessmentInput;
  const engine = createCliGenerationEngine(engineId);
  const options = generationOptions(args, selection.model);
  const outDir = resolve(resolveUserPath(
    readFlag(args, "--out") ??
      (sourceBundle
        ? join(dirname(resolveUserPath(sourceBundle)), `${basename(sourceBundle)}-retry-${engineId}-${assessmentTimestamp()}`)
        : join(process.cwd(), ".gentlesmith-assessments", assessmentTimestamp())),
  ));
  const prompt = buildHarnessAssessmentPrompt(scan, intent, environmentEvidence);
  console.log(`\n⚒ Assessing your harness with ${engine.label} · ${selection.model}...`);
  console.log(`  ${evaluateAssistedTaskRisk("harness-assessment", selection.posture).notice}`);
  let result;
  try {
    result = await withAssessmentProgress(
      async () => {
        await probeGenerationEngine(engine, options);
        return runHarnessAssessment(scan, intent, engine, options, environmentEvidence);
      },
      engine.label,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let bundle;
    try {
      bundle = await writeFailedAssessmentBundle(outDir, {
        intent,
        scan,
        environmentEvidence,
        prompt,
        engine: engineId,
        model: options.model,
        error: message,
        partialProposal: error instanceof AssessmentProposalError
          ? error.proposal
          : undefined,
        incompleteProposal: error instanceof IncompleteAssessmentProposalError,
      });
    } catch (saveError) {
      const saveMessage = saveError instanceof Error ? saveError.message : String(saveError);
      throw new Error(`${message}\nAssessment attempt could not be saved: ${saveMessage}`);
    }
    throw new Error(`${message}\nAssessment attempt saved to ${bundle.directory}`);
  }
  const bundle = await writeAssessmentBundle(outDir, result);

  console.log(`✓ Assessment proposal completed · ${formatGenerationMetrics(result.proposal.metrics)}`);
  const redactions = formatRedactions(result.proposal.redactions);
  if (redactions) console.log(`  ${redactions}`);
  if (result.validationWarnings.length > 0) {
    console.log(`  ${result.validationWarnings.length} deterministic validation warning(s) require review.`);
  }
  console.log(`  Bundle: ${bundle.directory}`);
  console.log("  Existing harness files were not changed.");
  console.log("\nReview:");
  console.log(`  ${bundle.files.proposal}`);
  console.log(`  ${bundle.files.structured}`);
  console.log(`  ${bundle.files.activity}`);
  console.log(`  ${bundle.files.context}`);
}

async function collectFreshAssessmentInput(args: string[]): Promise<{
  intent: AssessmentIntent;
  scan: ScanSetupResult;
  environmentEvidence: AssessmentEnvironmentEvidence;
}> {
  const intent = await collectAssessmentIntent(args);
  const scan = await scanAgentSetup();
  const environmentEvidence = await collectAssessmentEnvironmentEvidence(scan);
  return { intent, scan, environmentEvidence };
}

async function collectAssessmentIntent(args: string[]): Promise<AssessmentIntent> {
  const believedCurrentState = readFlag(args, "--current") ?? await input({
    message: "What do you believe your current agent setup contains?",
    validate: requiredAnswer,
  });
  const desiredState = readFlag(args, "--goal") ?? await input({
    message: "What do you want your harness setup to become?",
    validate: requiredAnswer,
  });
  const flagBoundaries = readRepeatedFlag(args, "--boundary");
  const boundaryAnswer = flagBoundaries.length > 0 || !process.stdin.isTTY
    ? undefined
    : await input({
      message: "What must Gentlesmith preserve or avoid?",
      default: "Do not modify existing agent files; keep private capabilities private.",
    });
  const includeProfileSuggestions = args.includes("--profiles")
    ? true
    : args.includes("--no-profiles") || !process.stdin.isTTY
      ? false
      : await confirm({
        message: "Should this assessment suggest additional profiles?",
        default: false,
      });
  return {
    believedCurrentState: believedCurrentState.trim(),
    desiredState: desiredState.trim(),
    boundaries: flagBoundaries.length > 0
      ? flagBoundaries
      : boundaryAnswer?.trim()
        ? [boundaryAnswer.trim()]
        : [],
    includeProfileSuggestions,
  };
}

async function loadAssessmentContext(bundlePath: string): Promise<{
  intent: AssessmentIntent;
  scan: ScanSetupResult;
  environmentEvidence: AssessmentEnvironmentEvidence;
}> {
  const resolved = resolve(resolveUserPath(bundlePath));
  const raw = await readFile(join(resolved, "assessment-context.json"), "utf8");
  const parsed = JSON.parse(raw) as {
    intent?: AssessmentIntent;
    scan?: ScanSetupResult;
    environmentEvidence?: AssessmentEnvironmentEvidence;
  };
  if (!parsed.intent || !parsed.scan) {
    throw new Error(`Invalid assessment bundle: ${resolved}`);
  }
  const environmentEvidence = assessmentEvidenceNeedsRefresh(parsed.environmentEvidence)
    ? await collectAssessmentEnvironmentEvidence(parsed.scan)
    : parsed.environmentEvidence;
  if (!environmentEvidence) {
    throw new Error(`Could not refresh assessment evidence: ${resolved}`);
  }
  return {
    intent: parsed.intent,
    scan: parsed.scan,
    environmentEvidence,
  };
}

async function resolveConfiguredSelection(
  args: string[],
  options: { allowOnboarding: boolean },
): Promise<GenerationSelection> {
  const engineValue = readFlag(args, "--engine");
  if (engineValue && !isEngineId(engineValue)) {
    throw new Error(`Unknown engine: ${engineValue}. Use one of: codex, claude, gemini, opencode.`);
  }
  const paths = resolveRuntimePaths();
  const explicitEngine = engineValue && isEngineId(engineValue) ? engineValue : undefined;
  const explicitModel = readFlag(args, "--model");
  let profile;
  try {
    profile = await loadEngineProfile(paths.engineProfileFile);
  } catch (error) {
    if (!explicitEngine || !explicitModel?.trim()) throw error;
  }
  let selection = resolveGenerationSelection({ explicitEngine, explicitModel, profile });
  if (!selection && options.allowOnboarding) {
    profile = await configureEngineProfile();
    selection = resolveGenerationSelection({ profile });
  }
  if (!selection) {
    throw new Error(
      "Assisted operations require an explicit engine and model. Run `gentlesmith engine configure` or pass --engine and --model.",
    );
  }
  return selection;
}

function generationOptions(args: string[], selectedModel?: string) {
  const model = readFlag(args, "--model") ?? selectedModel;
  const timeoutSeconds = readFlag(args, "--timeout");
  const timeoutMs = timeoutSeconds ? Number(timeoutSeconds) * 1000 : undefined;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error("--timeout must be a positive number of seconds.");
  }
  return {
    model,
    timeoutMs,
  };
}

async function withAssessmentProgress<T>(operation: () => Promise<T>, label: string): Promise<T> {
  if (!process.stdout.isTTY) return operation();
  const startedAt = Date.now();
  const frames = ["⚒", "✦", "✧", "✦"];
  let index = 0;
  const timer = setInterval(() => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    process.stdout.write(`\r${frames[index++ % frames.length]} ${label} is assessing the harness... ${elapsed}s`);
  }, 250);
  try {
    return await operation();
  } finally {
    clearInterval(timer);
    process.stdout.write("\r\x1b[2K");
  }
}

function requiredAnswer(value: string): true | string {
  return value.trim() ? true : "This answer is required to avoid speculative work.";
}

function assessmentTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function formatDuration(durationMs: number): string {
  return durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`;
}

function formatRedactions(redactions: AgentProposal["redactions"]): string | undefined {
  if (!redactions) return undefined;
  const kinds = Object.entries(redactions.secrets);
  const secrets = kinds.reduce((sum, [, count]) => sum + (count ?? 0), 0);
  const detail = secrets > 0 ? ` (${kinds.map(([kind, count]) => `${kind} ${count}`).join(", ")})` : "";
  const paths = `${redactions.homePaths} home path${redactions.homePaths === 1 ? "" : "s"}`;
  return `Redacted before sending to the engine: ${secrets} secret value${secrets === 1 ? "" : "s"}${detail} · ${paths}`;
}

function formatGenerationMetrics(metrics: AgentProposal["metrics"]): string {
  return [
    formatDuration(metrics.durationMs),
    metrics.totalTokens !== undefined
      ? `${metrics.totalTokens.toLocaleString("en-US")} tokens`
      : undefined,
    metrics.model,
  ].filter(Boolean).join(" · ");
}

export function renderCleanupResult(
  result: CleanupCoachResult,
  options: { includePrompt?: boolean } = {},
): string {
  return [
    renderCleanupPlan(result.plan, options),
    "",
    `Agent proposal (${result.proposal.engine}):`,
    result.proposal.content,
    "",
    `Generation: ${formatGenerationMetrics(result.proposal.metrics)}`,
    formatRedactions(result.proposal.redactions),
    "Gentlesmith did not apply any changes. Review the proposal before running a command.",
  ].filter((line) => line !== undefined).join("\n");
}

export function renderEngineList(): string {
  const engines = listCliGenerationEngines();
  return [
    "gentlesmith — generation engines",
    ...engines.map((engine) => `${engine.available ? "✓" : "·"} ${engine.id.padEnd(8)} ${engine.label}`),
    "",
    "Run one safely:",
    "  gentlesmith coach cleanup --engine <engine>",
  ].join("\n");
}

export function renderCleanupPlan(plan: CleanupPlan, options: { includePrompt?: boolean } = {}): string {
  const lines = [
    "gentlesmith — coach cleanup",
    plan.summary,
    "",
    "Findings:",
    ...plan.findings.map((finding) => `  - ${finding}`),
    "",
    "Recommended actions:",
    ...plan.recommendedActions.map((action, index) => `  ${index + 1}. ${action}`),
    "",
    "Suggested commands:",
    ...plan.suggestedCommands.map((command) => `  ${command}`),
    "",
    "Risks to review:",
    ...plan.risks.map((risk) => `  - ${risk}`),
  ];

  if (options.includePrompt) {
    lines.push("", "Agent handoff prompt:", "```text", plan.agentHandoffPrompt, "```");
  } else {
    lines.push("", "Agent handoff:");
    lines.push("  gentlesmith coach cleanup --prompt");
  }

  return lines.join("\n");
}
