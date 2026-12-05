import { existsSync } from "node:fs";
import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { GenerationEngine, GenerationOptions } from "./generation-engine";
import {
  buildHarnessAssessmentPrompt,
  IncompleteAssessmentProposalError,
  runHarnessAssessment,
  writeAssessmentBundle,
  writeFailedAssessmentBundle,
  type AssessmentIntent,
  type HarnessAssessmentResult,
} from "./harness-assessment";
import {
  collectAssessmentEnvironmentEvidence,
  type AssessmentEnvironmentEvidence,
} from "./assessment-evidence";
import { createProfileDraftFromAssessment, publishStagedDirectory, type ProfileDraftResult } from "./profile-draft";
import { scanAgentSetup, type ScanSetupResult } from "./scan-setup";

export interface CreateAlignmentProposalInput {
  workspaceRoot: string;
  runtimeHome: string;
  packageRoot: string;
  profileName: string;
  draftName: string;
  intent: AssessmentIntent;
  engine: GenerationEngine;
  generationOptions?: GenerationOptions;
}

export interface AlignmentProposalDependencies {
  scan(): Promise<ScanSetupResult>;
  collectEvidence(scan: ScanSetupResult): Promise<AssessmentEnvironmentEvidence>;
  now(): Date;
  randomId(): string;
}

export interface AlignmentProposalResult {
  assessmentDir: string;
  draftDir: string;
  assessment: HarnessAssessmentResult;
  draft: ProfileDraftResult;
}

export class AlignmentProposalError extends Error {
  constructor(
    message: string,
    readonly assessmentDir: string,
  ) {
    super(message);
    this.name = "AlignmentProposalError";
  }
}

const DEFAULT_DEPENDENCIES: AlignmentProposalDependencies = {
  scan: scanAgentSetup,
  collectEvidence: collectAssessmentEnvironmentEvidence,
  now: () => new Date(),
  randomId: () => crypto.randomUUID().slice(0, 8),
};

export async function createAlignmentProposal(
  input: CreateAlignmentProposalInput,
  dependencies: AlignmentProposalDependencies = DEFAULT_DEPENDENCIES,
): Promise<AlignmentProposalResult> {
  const operationId = [
    timestamp(dependencies.now()),
    slug(input.draftName),
    dependencies.randomId(),
  ].join("-");
  const workspaceRoot = await realpath(resolve(input.workspaceRoot));
  const assessmentRoot = join(workspaceRoot, ".gentlesmith-assessments");
  await assertNoSymlinkedOutputAncestors(assessmentRoot);
  await mkdir(assessmentRoot, { recursive: true });
  await assertNoSymlinkedOutputAncestors(assessmentRoot);
  const assessmentDir = join(
    assessmentRoot,
    operationId,
  );
  const assessmentStage = `${assessmentDir}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const draftDir = join(
    workspaceRoot,
    ".gentlesmith-drafts",
    operationId,
  );
  if (existsSync(assessmentDir)) {
    throw new Error(`Refusing to overwrite existing assessment directory: ${assessmentDir}`);
  }

  let scan: ScanSetupResult;
  let evidence: AssessmentEnvironmentEvidence;
  try {
    scan = await dependencies.scan();
    evidence = await dependencies.collectEvidence(scan);
  } catch (error) {
    await finalizeAssessmentStage(
      assessmentStage,
      assessmentDir,
      () => writeEarlyFailureBundle(assessmentStage, "environment-discovery", error),
    );
    throw new AlignmentProposalError(
      `${errorMessage(error)} Alignment attempt saved to ${assessmentDir}.`,
      assessmentDir,
    );
  }
  let assessment: HarnessAssessmentResult;
  try {
    assessment = await runHarnessAssessment(
      scan,
      input.intent,
      input.engine,
      input.generationOptions,
      evidence,
    );
  } catch (error) {
    await finalizeAssessmentStage(
      assessmentStage,
      assessmentDir,
      () => writeFailedAssessmentBundle(assessmentStage, {
        intent: input.intent,
        scan,
        environmentEvidence: evidence,
        prompt: buildHarnessAssessmentPrompt(scan, input.intent, evidence),
        engine: input.engine.id,
        model: input.generationOptions?.model,
        error: errorMessage(error),
        partialProposal: error instanceof IncompleteAssessmentProposalError
          ? error.proposal
          : undefined,
        incompleteProposal: error instanceof IncompleteAssessmentProposalError,
      }),
    );
    throw new AlignmentProposalError(
      `${errorMessage(error)} Assessment attempt saved to ${assessmentDir}.`,
      assessmentDir,
    );
  }
  await finalizeAssessmentStage(
    assessmentStage,
    assessmentDir,
    () => writeAssessmentBundle(assessmentStage, assessment),
  );
  let draft: ProfileDraftResult;
  try {
    draft = await createProfileDraftFromAssessment({
      assessmentDir,
      profileName: input.profileName,
      draftName: input.draftName,
      outDir: draftDir,
      runtimeHome: input.runtimeHome,
      packageRoot: input.packageRoot,
    });
  } catch (error) {
    throw new AlignmentProposalError(
      `${errorMessage(error)} Assessment remains available at ${assessmentDir}.`,
      assessmentDir,
    );
  }
  return {
    assessmentDir,
    draftDir,
    assessment,
    draft,
  };
}

function timestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function slug(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!normalized) throw new Error("Alignment proposal requires a portable draft name.");
  return normalized;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writeEarlyFailureBundle(
  outDir: string,
  phase: string,
  error: unknown,
): Promise<void> {
  await mkdir(outDir);
  const message = errorMessage(error);
  await writeFile(join(outDir, "assessment.json"), `${JSON.stringify({
    status: "failed",
    phase,
    error: message,
  }, null, 2)}\n`, "utf8");
  await writeFile(join(outDir, "run-metadata.json"), `${JSON.stringify({
    status: "failed",
    phase,
    error: message,
    appliedChanges: false,
  }, null, 2)}\n`, "utf8");
}

async function finalizeAssessmentStage(
  stageDir: string,
  finalDir: string,
  writeBundle: () => Promise<unknown>,
): Promise<void> {
  try {
    await writeBundle();
    await publishStagedDirectory(stageDir, finalDir);
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true });
    throw error;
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
