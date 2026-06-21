import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentProposal, GenerationEngine, GenerationOptions } from "./generation-engine";
import { generateAgentProposal } from "./generation-engine";
import type { ScanSetupResult } from "./scan-setup";
import type { SkillHit } from "./discover-skills";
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
  structured: StructuredHarnessAssessment;
  validationWarnings: string[];
}

export interface StructuredHarnessAssessment {
  executiveAssessment: string;
  facts: {
    confirmedCurrentState: string;
  };
  inferences: {
    differencesFromUserUnderstanding: string;
    conflictsAndDuplication: string;
    desiredStateGaps: string;
  };
  actions: {
    proposedSourceOfTruth: string;
    proposedModularChanges: string;
    capabilitiesAndTargetExceptions: string;
    safeMigrationSequence: string;
  };
  unknowns: string;
  optionalProfileSuggestions?: string;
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
    structured: string;
    activity: string;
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
  const structured = parseStructuredAssessment(
    proposal.content,
    intent.includeProfileSuggestions,
  );
  const validationWarnings = validateStructuredAssessment(structured, environmentEvidence);
  return {
    intent,
    scan,
    environmentEvidence,
    prompt,
    proposal,
    structured,
    validationWarnings,
  };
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
  return required.filter((section) => {
    const heading = new RegExp(`^##\\s+${escapeRegExp(section)}\\s*$`, "mi");
    return !heading.test(content) || !extractAssessmentSection(content, section);
  });
}

export function parseStructuredAssessment(
  content: string,
  includeProfileSuggestions: boolean,
): StructuredHarnessAssessment {
  const missing = missingAssessmentSections(content, includeProfileSuggestions);
  if (missing.length > 0) {
    throw new Error(`Cannot structure incomplete assessment; missing sections: ${missing.join(", ")}`);
  }
  const section = (name: string) => extractAssessmentSection(content, name);
  return {
    executiveAssessment: section("Executive assessment"),
    facts: {
      confirmedCurrentState: section("Confirmed current state"),
    },
    inferences: {
      differencesFromUserUnderstanding: section("Differences from the user's understanding"),
      conflictsAndDuplication: section("Conflicts and duplication"),
      desiredStateGaps: section("Desired-state gaps"),
    },
    actions: {
      proposedSourceOfTruth: section("Proposed source of truth"),
      proposedModularChanges: section("Proposed modular changes"),
      capabilitiesAndTargetExceptions: section("Capabilities and target-specific exceptions"),
      safeMigrationSequence: section("Safe migration sequence"),
    },
    unknowns: section("Missing evidence and questions"),
    optionalProfileSuggestions: includeProfileSuggestions
      ? section("Optional profile suggestions")
      : undefined,
  };
}

export function validateStructuredAssessment(
  assessment: StructuredHarnessAssessment,
  evidence?: AssessmentEnvironmentEvidence,
): string[] {
  const warnings: string[] = [];
  const confirmed = assessment.facts.confirmedCurrentState;
  const confirmedBlocks = confirmed.split(/\n\s*\n/);
  const liveOwners = new Set(
    evidence?.instructionOwnership
      .filter((entry) => entry.evidenceClass === "live-instruction")
      .flatMap((entry) => entry.personaOwners) ?? [],
  );
  if (
    confirmedBlocks.some((block) => /\bjarvis\b/i.test(block) && /\b(live|active|applied)\b/i.test(block)) &&
    !liveOwners.has("gentlesmith-jarvis")
  ) {
    warnings.push(
      "Confirmed state claims Jarvis is live, but no live instruction evidence has the Gentlesmith Jarvis owner.",
    );
  }
  if (
    confirmedBlocks.some((block) =>
      /\b(gentleman|senior architect)\b/i.test(block) &&
      /\b(live|active|applied)\b/i.test(block)
    ) &&
    !liveOwners.has("gentle-ai-gentleman")
  ) {
    warnings.push(
      "Confirmed state claims the Gentleman persona is live, but no live instruction evidence has that owner.",
    );
  }

  const actions = Object.values(assessment.actions).join("\n");
  if (/(?:sync|apply)[^\n`]*--apply|--apply[^\n`]*(?:sync|apply)/i.test(actions)) {
    warnings.push(
      "Migration proposes an apply command. Keep the assessment preview-only until conflicts are resolved per target.",
    );
  }
  if (confirmedBlocks.some(claimsRenderedPreviewIsLive)) {
    warnings.push(
      "Confirmed state treats rendered-preview evidence as live. Rendered output does not prove target application.",
    );
  }
  const serializedEvidence = JSON.stringify(evidence ?? {}).toLowerCase();
  for (const match of actions.matchAll(/\b(?:setting|key|field|option)\b[^.\n`]*`([^`]+)`/gi)) {
    const key = /^([a-z][a-z0-9_-]*)\s*(?::|$)/i.exec(match[1].trim())?.[1];
    if (
      key &&
      !serializedEvidence.includes(key.toLowerCase())
    ) {
      warnings.push(
        `Proposal references unverified configuration key \`${key}\`. Move it to missing evidence until the adapter verifies it.`,
      );
    }
  }
  return warnings;
}

function claimsRenderedPreviewIsLive(block: string): boolean {
  if (!/\.last-rendered/i.test(block)) return false;
  return /\b(?:is|are|was|were|shows?\s+\w+\s+is)\s+(?:the\s+)?(?:current\s+)?(?:live|active|applied)\b/i.test(block);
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
    skills: assessmentSkillEvidence(scan.skills ?? []),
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
    "Evidence discipline:",
    "- Put only directly supported observations under Confirmed current state and cite the supplied path or evidence field.",
    "- Put interpretations under differences, conflicts, or gaps; state uncertainty when evidence is incomplete.",
    "- Put changes only under the proposed/action sections. A proposal is not a confirmed fact.",
    "- Put unsupported or version-sensitive claims under Missing evidence and questions.",
    "",
    "For every proposed change, state: evidence, reason, expected value, portability, and risk.",
    "Migration must remain preview-first and one target at a time. Never recommend applying all targets before ownership conflicts are resolved.",
    "Do not apply anything. This assessment will be compared with a separate human assessment.",
    "",
    "Scan evidence (JSON):",
    JSON.stringify(evidence, null, 2),
  ].join("\n");
}

function assessmentSkillEvidence(skills: SkillHit[]) {
  const grouped = new Map<string, {
    id: string;
    ownership: SkillHit["ownership"];
    provider?: SkillHit["provider"];
    registryPath?: string;
    generationEngine?: string;
    targets: SkillHit["source"][];
    evidencePaths: string[];
  }>();
  for (const skill of skills) {
    const current = grouped.get(skill.name);
    if (current) {
      current.targets.push(skill.source);
      current.evidencePaths.push(skill.path);
      current.provider ??= skill.provider;
      current.registryPath ??= skill.registryPath;
      current.generationEngine ??= skill.generationEngine;
      continue;
    }
    grouped.set(skill.name, {
      id: skill.name,
      ownership: skill.ownership,
      provider: skill.provider,
      registryPath: skill.registryPath,
      generationEngine: skill.generationEngine,
      targets: [skill.source],
      evidencePaths: [skill.path],
    });
  }
  return Array.from(grouped.values())
    .map(({ evidencePaths, targets, ...skill }) => ({
      ...skill,
      targets: Array.from(new Set(targets)).sort(),
      evidencePath: evidencePaths.sort()[0],
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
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
    structured: join(outDir, "assessment.json"),
    activity: join(outDir, "agent-activity.json"),
    run: join(outDir, "run-metadata.json"),
  };

  await writeFile(files.context, JSON.stringify({
    intent: result.intent,
    scan: result.scan,
    environmentEvidence: result.environmentEvidence,
  }, null, 2) + "\n", "utf8");
  await writeFile(files.prompt, result.prompt + "\n", "utf8");
  await writeFile(files.proposal, result.proposal.content + "\n", "utf8");
  await writeFile(files.structured, JSON.stringify({
    ...result.structured,
    validationWarnings: result.validationWarnings,
  }, null, 2) + "\n", "utf8");
  await writeFile(
    files.activity,
    JSON.stringify(result.proposal.activity ?? [], null, 2) + "\n",
    "utf8",
  );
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
    structured: join(outDir, "assessment.json"),
    activity: join(outDir, "agent-activity.json"),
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
  await writeFile(files.structured, JSON.stringify({
    status: "failed",
    error: input.error,
  }, null, 2) + "\n", "utf8");
  await writeFile(
    files.activity,
    JSON.stringify(input.partialProposal?.activity ?? [], null, 2) + "\n",
    "utf8",
  );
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

function extractAssessmentSection(content: string, section: string): string {
  const heading = new RegExp(`^##\\s+${escapeRegExp(section)}\\s*$`, "mi");
  const match = heading.exec(content);
  if (!match) return "";
  const start = match.index + match[0].length;
  const remainder = content.slice(start);
  const nextHeading = /^##\s+/m.exec(remainder);
  return remainder.slice(0, nextHeading?.index ?? remainder.length).trim();
}
