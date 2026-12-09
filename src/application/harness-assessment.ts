import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentProposal, GenerationEngine, GenerationOptions } from "./generation-engine";
import { generateAgentProposal } from "./generation-engine";
import type { ScanSetupResult } from "./scan-setup";
import type { SkillHit } from "./discover-skills";
import type { AssessmentEnvironmentEvidence } from "./assessment-evidence";
import { buildAssessmentSynthesisEvidence, validateAssessmentProfileSynthesis,
  type AssessmentProfileSynthesisV1, type AssessmentSynthesisEvidence } from "./assessment-profile-synthesis";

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
  profileSynthesis?: AssessmentProfileSynthesisV1;
  profileSynthesisDigest?: string;
  synthesisDiagnostics: string[];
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

export class AssessmentProposalError extends Error {
  constructor(
    readonly proposal: AgentProposal,
    message: string,
  ) {
    super(message);
    this.name = "AssessmentProposalError";
  }
}

export class IncompleteAssessmentProposalError extends AssessmentProposalError {
  constructor(
    proposal: AgentProposal,
    readonly missingSections: string[],
  ) {
    super(proposal, `Assessment proposal is incomplete; missing sections: ${missingSections.join(", ")}`);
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
  incompleteProposal?: boolean;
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
  try {
    const parsed = parseAssessmentResponse(
      proposal.content,
      intent.includeProfileSuggestions,
      buildAssessmentSynthesisEvidence(scan, intent, environmentEvidence),
    );
    if (parsed.missingSections.length > 0) throw new IncompleteAssessmentProposalError(proposal, parsed.missingSections);
    const structured = parsed.structured!;
    const validationWarnings = validateStructuredAssessment(structured, environmentEvidence);
    return {
      intent,
      scan,
      environmentEvidence,
      prompt,
      proposal,
      structured,
      ...parsed.synthesis,
      synthesisDiagnostics: parsed.synthesisDiagnostics,
      validationWarnings,
    };
  } catch (error) {
    if (error instanceof AssessmentProposalError) throw error;
    throw new AssessmentProposalError(proposal, errorMessage(error));
  }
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

function parseAssessmentResponse(
  content: string,
  includeProfileSuggestions: boolean,
  evidence: AssessmentSynthesisEvidence,
): { structured?: StructuredHarnessAssessment; missingSections: string[];
  synthesis?: { profileSynthesis: AssessmentProfileSynthesisV1; profileSynthesisDigest: string };
  synthesisDiagnostics: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    if (content.trimStart().startsWith("{")) throw new Error(`Invalid assessment JSON: ${errorMessage(error)}`);
    const missingSections = missingAssessmentSections(content, includeProfileSuggestions);
    return { structured: missingSections.length ? undefined : parseStructuredAssessment(content, includeProfileSuggestions),
      missingSections, synthesisDiagnostics: [] };
  }
  const raw = assessmentObject(parsed, "assessment response");
  const preferred = "assessment" in raw || "profileSynthesis" in raw || "schemaVersion" in raw;
  if (!preferred) return { structured: structuredAssessmentObject(raw, includeProfileSuggestions), missingSections: [], synthesisDiagnostics: [] };
  assessmentKeys(raw, ["schemaVersion", "assessment", "profileSynthesis"], "assessment response");
  if (raw.schemaVersion !== 1) throw new Error("assessment response.schemaVersion must be 1");
  const structured = structuredAssessmentObject(raw.assessment, includeProfileSuggestions);
  if (raw.profileSynthesis === undefined) return { structured, missingSections: [], synthesisDiagnostics: [] };
  const validation = validateAssessmentProfileSynthesis(raw.profileSynthesis, evidence);
  return { structured, missingSections: [],
    ...(validation.synthesis && validation.digest ? { synthesis: {
      profileSynthesis: validation.synthesis, profileSynthesisDigest: validation.digest,
    } } : {}), synthesisDiagnostics: validation.diagnostics };
}

function structuredAssessmentObject(raw: unknown, includeProfileSuggestions: boolean): StructuredHarnessAssessment {
  const value = assessmentObject(raw, "assessment");
  assessmentKeys(value, ["executiveAssessment", "facts", "inferences", "actions", "unknowns", "optionalProfileSuggestions", "validationWarnings"], "assessment");
  const facts = assessmentObject(value.facts, "assessment.facts");
  const inferences = assessmentObject(value.inferences, "assessment.inferences");
  const actions = assessmentObject(value.actions, "assessment.actions");
  assessmentKeys(facts, ["confirmedCurrentState"], "assessment.facts");
  assessmentKeys(inferences, ["differencesFromUserUnderstanding", "conflictsAndDuplication", "desiredStateGaps"], "assessment.inferences");
  assessmentKeys(actions, ["proposedSourceOfTruth", "proposedModularChanges", "capabilitiesAndTargetExceptions", "safeMigrationSequence"], "assessment.actions");
  const read = (object: Record<string, unknown>, key: string, label: string) => assessmentText(object[key], `${label}.${key}`);
  const optional = value.optionalProfileSuggestions === undefined ? undefined : assessmentText(value.optionalProfileSuggestions, "assessment.optionalProfileSuggestions");
  if (includeProfileSuggestions && !optional) throw new Error("assessment.optionalProfileSuggestions must be provided");
  return { executiveAssessment: read(value, "executiveAssessment", "assessment"),
    facts: { confirmedCurrentState: read(facts, "confirmedCurrentState", "assessment.facts") },
    inferences: { differencesFromUserUnderstanding: read(inferences, "differencesFromUserUnderstanding", "assessment.inferences"),
      conflictsAndDuplication: read(inferences, "conflictsAndDuplication", "assessment.inferences"),
      desiredStateGaps: read(inferences, "desiredStateGaps", "assessment.inferences") },
    actions: { proposedSourceOfTruth: read(actions, "proposedSourceOfTruth", "assessment.actions"),
      proposedModularChanges: read(actions, "proposedModularChanges", "assessment.actions"),
      capabilitiesAndTargetExceptions: read(actions, "capabilitiesAndTargetExceptions", "assessment.actions"),
      safeMigrationSequence: read(actions, "safeMigrationSequence", "assessment.actions") },
    unknowns: read(value, "unknowns", "assessment"),
    ...(optional ? { optionalProfileSuggestions: optional } : {}),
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

// A sentence ends at terminal punctuation followed by whitespace, so the dot in
// ".last-rendered" or "codex.md" never splits the preview name from its claim.
function claimsRenderedPreviewIsLive(block: string): boolean {
  return block.split(/(?<=[.!?])\s+|[;\n]/).some((sentence) => {
    if (!/\.last-rendered/i.test(sentence)) return false;
    for (const match of sentence.matchAll(/\b(?:live|active|applied)\b/gi)) {
      const clause = sentence.slice(0, match.index).split(/[.;:!?\n]|,\s*(?:but|while|whereas)\b/i).pop() ?? "";
      if (!/\b(?:not|never|no)\b|n't\b/i.test(clause)) return true;
    }
    return false;
  });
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
    synthesisEvidence: buildAssessmentSynthesisEvidence(scan, intent, environmentEvidence),
  };
  const responseSkeleton = {
    schemaVersion: 1,
    assessment: {
      executiveAssessment: "string",
      facts: { confirmedCurrentState: "string" },
      inferences: {
        differencesFromUserUnderstanding: "string",
        conflictsAndDuplication: "string",
        desiredStateGaps: "string",
      },
      actions: {
        proposedSourceOfTruth: "string",
        proposedModularChanges: "string",
        capabilitiesAndTargetExceptions: "string",
        safeMigrationSequence: "string",
      },
      unknowns: "string",
      ...(intent.includeProfileSuggestions ? { optionalProfileSuggestions: "string" } : {}),
    },
    profileSynthesis: {
      schemaVersion: 1,
      description: "string",
      artifacts: [{
        id: "portable-id",
        type: "context",
        description: "string",
        privacy: "private",
        exposure: "embed",
        tags: ["persona"],
        body: "string",
        evidenceRefs: ["intent:desired-state"],
        requires: { artifacts: [], capabilities: [], skills: [] },
      }],
      capabilityRefs: [],
      skillRefs: [],
      targets: [],
    },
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
    "- Preferred: return one complete JSON object only, without Markdown fences.",
    "- Use exactly the nested keys shown here; do not flatten, rename, or add fields.",
    "Exact JSON skeleton:",
    JSON.stringify(responseSkeleton),
    "- `profileSynthesis` is optional. Omit it when no synthesis is warranted.",
    "- `optionalProfileSuggestions` is allowed only when profile suggestions were requested.",
    "- `tags` and `requires` are optional. Tags are canonical portable identifiers. Artifact type must be context, rule, workflow, or prompt; privacy must be public, private, or local; exposure must be embed, mention, or none.",
    "- When describing a desired persona, tag exactly one primary context artifact with `persona`; synthesis tags are informational and never authorize destructive migration.",
    "- Every synthesized artifact needs known evidenceRefs. Use only refs listed under synthesisEvidence.",
    "- Never include env, paths, provider, ownership, overrides, operational metadata, or inline secret values.",
    "- Legacy Markdown remains accepted when complete, using these headings:",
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
    ...(result.profileSynthesis ? { profileSynthesis: result.profileSynthesis } : {}),
    ...(result.profileSynthesisDigest ? { profileSynthesisDigest: result.profileSynthesisDigest } : {}),
    synthesisDiagnostics: result.synthesisDiagnostics,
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
    ...(result.proposal.redactions ? { redactions: result.proposal.redactions } : {}),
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
        input.incompleteProposal ? "# Incomplete assessment proposal" : "# Invalid assessment proposal",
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

function assessmentObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function assessmentKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new Error(`${label} contains unknown field: ${unknown}`);
}

function assessmentText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.replace(/\r\n?/g, "\n").trim();
}
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
