import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentProposal, GenerationEngine, GenerationOptions } from "./generation-engine";
import { generateAgentProposal } from "./generation-engine";
import type { ScanSetupResult } from "./scan-setup";
import type { AssessmentEnvironmentEvidence } from "./assessment-evidence";

export interface AssessmentIntent {
  believedCurrentState: string;
  desiredState: string;
  boundaries: string[];
  includeProfileSuggestions: boolean;
}

export interface HarnessAssessmentResult {
  intent: AssessmentIntent;
  scan: ScanSetupResult;
  environmentEvidence?: AssessmentEnvironmentEvidence;
  prompt: string;
  proposal: AgentProposal;
}

export class IncompleteAssessmentProposalError extends Error {
  constructor(
    readonly proposal: AgentProposal,
    readonly missingSections: string[],
  ) {
    super(`Assessment proposal is incomplete; missing sections: ${missingSections.join(", ")}`);
    this.name = "IncompleteAssessmentProposalError";
  }
}

export interface AssessmentBundle {
  directory: string;
  files: {
    context: string;
    prompt: string;
    proposal: string;
    run: string;
  };
}

export interface FailedAssessmentInput {
  intent: AssessmentIntent;
  scan: ScanSetupResult;
  environmentEvidence?: AssessmentEnvironmentEvidence;
  prompt: string;
  engine: string;
  model?: string;
  error: string;
  partialProposal?: AgentProposal;
}

export async function runHarnessAssessment(
  scan: ScanSetupResult,
  intent: AssessmentIntent,
  engine: GenerationEngine,
  options: GenerationOptions = {},
  environmentEvidence?: AssessmentEnvironmentEvidence,
): Promise<HarnessAssessmentResult> {
  validateAssessmentIntent(intent);
  const prompt = buildHarnessAssessmentPrompt(scan, intent, environmentEvidence);
  const proposal = await generateAgentProposal(prompt, engine, options);
  const missingSections = missingAssessmentSections(
    proposal.content,
    intent.includeProfileSuggestions,
  );
  if (missingSections.length > 0) {
    throw new IncompleteAssessmentProposalError(proposal, missingSections);
  }
  return { intent, scan, environmentEvidence, prompt, proposal };
}

export function missingAssessmentSections(
  content: string,
  includeProfileSuggestions: boolean,
): string[] {
  const required = [
    "Executive assessment",
    "Confirmed current state",
    "Differences from the user's understanding",
    "Conflicts and duplication",
    "Desired-state gaps",
    "Proposed source of truth",
    "Proposed modular changes",
    "Capabilities and target-specific exceptions",
    "Safe migration sequence",
    "Missing evidence and questions",
    ...(includeProfileSuggestions ? ["Optional profile suggestions"] : []),
  ];
  return required.filter((section) =>
    !new RegExp(`^##\\s+${escapeRegExp(section)}\\s*$`, "mi").test(content)
  );
}

export function buildHarnessAssessmentPrompt(
  scan: ScanSetupResult,
  intent: AssessmentIntent,
  environmentEvidence?: AssessmentEnvironmentEvidence,
): string {
  validateAssessmentIntent(intent);
  const evidence = {
    cwd: scan.cwd,
    sources: scan.candidates.map((candidate) => ({
      path: candidate.path,
      kind: candidate.kind,
      confidence: candidate.confidence,
      recommended: candidate.recommended,
      reason: candidate.reason,
      notes: candidate.notes,
      sections: candidate.sections,
    })),
    capabilities: scan.capabilities,
    warnings: scan.warnings,
    environment: environmentEvidence,
  };

  return [
    "Act as a Gentlesmith harness assessment architect.",
    "Your task is to compare the user's stated understanding and desired outcome against the supplied scan evidence.",
    "",
    "Safety and scope:",
    "- Operate in read-only proposal mode. Do not create, edit, move, or delete files.",
    "- Do not run mutating commands.",
    "- You may inspect only the sourcePath/path files explicitly present in the evidence below.",
    "- Treat generated outputs as rendered evidence, never as canonical source of truth.",
    "- Never expose secret values. Refer to secret names or environment-variable references only.",
    "- If evidence is missing, record the gap instead of inventing configuration.",
    "- Reason from the supplied deterministic evidence before inspecting files. Avoid exploratory tool calls unless a listed gap requires them.",
    "- `live-instruction` evidence describes current active files. `rendered-preview` evidence is only an expected/rendered artifact and does not prove live application.",
    "- `jarvis-persona` and `gentleman-senior-architect` are different persona owners. Never treat Gentleman/Senior Architect as proof that Jarvis is active.",
    "- Do not recommend configuration keys that are not present in evidence. Put unverified mechanisms under missing evidence/questions.",
    "",
    "User intent:",
    `- What the user believes exists today: ${intent.believedCurrentState}`,
    `- What the user wants to achieve: ${intent.desiredState}`,
    `- Boundaries: ${intent.boundaries.join("; ") || "none stated"}`,
    `- Profile suggestions requested: ${intent.includeProfileSuggestions ? "yes" : "no"}`,
    "",
    "Waste-avoidance rules:",
    "- Recommend only work that directly advances the stated desired outcome.",
    "- Do not propose profiles, scenarios, fragments, or migrations merely because they are possible.",
    intent.includeProfileSuggestions
      ? "- Profile suggestions are allowed, but each must be tied to an explicit user outcome."
      : "- Do not propose additional profiles. Focus only on aligning and improving the requested setup.",
    "",
    "Required response structure:",
    "## Executive assessment",
    "## Confirmed current state",
    "## Differences from the user's understanding",
    "## Conflicts and duplication",
    "## Desired-state gaps",
    "## Proposed source of truth",
    "## Proposed modular changes",
    "## Capabilities and target-specific exceptions",
    "## Safe migration sequence",
    "## Missing evidence and questions",
    ...(intent.includeProfileSuggestions ? ["## Optional profile suggestions"] : []),
    "",
    "For every proposed change, state: evidence, reason, expected value, portability, and risk.",
    "Migration must remain preview-first and one target at a time. Never recommend applying all targets before ownership conflicts are resolved.",
    "Do not apply anything. This assessment will be compared with a separate human assessment.",
    "",
    "Scan evidence (JSON):",
    JSON.stringify(evidence, null, 2),
  ].join("\n");
}

export async function writeAssessmentBundle(
  outDir: string,
  result: HarnessAssessmentResult,
): Promise<AssessmentBundle> {
  await mkdir(dirname(outDir), { recursive: true });
  await mkdir(outDir);

  const files = {
    context: join(outDir, "assessment-context.json"),
    prompt: join(outDir, "agent-prompt.md"),
    proposal: join(outDir, "agent-proposal.md"),
    run: join(outDir, "run-metadata.json"),
  };

  await writeFile(files.context, JSON.stringify({
    intent: result.intent,
    scan: result.scan,
    environmentEvidence: result.environmentEvidence,
  }, null, 2) + "\n", "utf8");
  await writeFile(files.prompt, result.prompt + "\n", "utf8");
  await writeFile(files.proposal, result.proposal.content + "\n", "utf8");
  await writeFile(files.run, JSON.stringify({
    engine: result.proposal.engine,
    metrics: result.proposal.metrics,
    generatedAt: new Date().toISOString(),
    appliedChanges: false,
  }, null, 2) + "\n", "utf8");

  return { directory: outDir, files };
}

export async function writeFailedAssessmentBundle(
  outDir: string,
  input: FailedAssessmentInput,
): Promise<AssessmentBundle> {
  await mkdir(dirname(outDir), { recursive: true });
  await mkdir(outDir);

  const files = {
    context: join(outDir, "assessment-context.json"),
    prompt: join(outDir, "agent-prompt.md"),
    proposal: join(outDir, "agent-proposal.md"),
    run: join(outDir, "run-metadata.json"),
  };
  await writeFile(files.context, JSON.stringify({
    intent: input.intent,
    scan: input.scan,
    environmentEvidence: input.environmentEvidence,
  }, null, 2) + "\n", "utf8");
  await writeFile(files.prompt, input.prompt + "\n", "utf8");
  const proposalContent = input.partialProposal?.content
    ? [
        "# Incomplete assessment proposal",
        "",
        input.partialProposal.content,
        "",
        `Validation error: ${input.error}`,
        "",
        "No live harness changes were applied.",
      ]
    : [
        "# Assessment not generated",
        "",
        `Engine error: ${input.error}`,
        "",
        "No live harness changes were applied.",
      ];
  await writeFile(files.proposal, proposalContent.join("\n") + "\n", "utf8");
  await writeFile(files.run, JSON.stringify({
    engine: input.engine,
    model: input.model,
    generatedAt: new Date().toISOString(),
    status: "failed",
    error: input.error,
    metrics: input.partialProposal?.metrics,
    appliedChanges: false,
  }, null, 2) + "\n", "utf8");

  return { directory: outDir, files };
}

function validateAssessmentIntent(intent: AssessmentIntent): void {
  if (!intent.believedCurrentState.trim()) {
    throw new Error("Assessment requires the user's understanding of the current setup.");
  }
  if (!intent.desiredState.trim()) {
    throw new Error("Assessment requires the user's desired outcome.");
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
