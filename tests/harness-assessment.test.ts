import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AssessmentProposalError,
  buildHarnessAssessmentPrompt,
  missingAssessmentSections,
  parseStructuredAssessment,
  runHarnessAssessment,
  validateStructuredAssessment,
  writeAssessmentBundle,
  writeFailedAssessmentBundle,
  type AssessmentIntent,
} from "../src/application/harness-assessment";
import type { GenerationEngine } from "../src/application/generation-engine";
import type { ScanSetupResult } from "../src/application/scan-setup";
import type { AssessmentEnvironmentEvidence } from "../src/application/assessment-evidence";

const scan: ScanSetupResult = {
  cwd: "/workspace",
  homeDir: "/home/user",
  candidates: [{
    path: "/home/user/.codex/AGENTS.md",
    kind: "personal-system",
    confidence: "high",
    recommended: true,
    reason: "known global agent instructions location",
    notes: [],
    sections: {
      import: 1,
      exclude: 0,
      review: 0,
      items: [{ title: "Rules", disposition: "import", reason: "durable behavior" }],
    },
  }],
  capabilities: [{
    id: "engram",
    kind: "mcp",
    target: "codex",
    sourcePath: "/home/user/.codex/config.toml",
    status: "detected",
  }],
  skills: [{
    name: "personal-finance-portfolio-manager",
    source: "codex",
    root: "/home/user/.codex/skills",
    path: "/home/user/.codex/skills/personal-finance-portfolio-manager/SKILL.md",
    ownership: "external",
    provider: "gentle-ai-agent-builder",
  }, {
    name: "personal-finance-portfolio-manager",
    source: "claude",
    root: "/home/user/.claude/skills",
    path: "/home/user/.claude/skills/personal-finance-portfolio-manager/SKILL.md",
    ownership: "external",
    provider: "gentle-ai-agent-builder",
  }],
  nextAction: {
    kind: "import-recommended",
    command: "gentlesmith import jarvis",
    sourcePath: "/home/user/.codex/AGENTS.md",
    note: "Use the safe starter.",
  },
  warnings: [],
};

const intent: AssessmentIntent = {
  believedCurrentState: "I have one Jarvis-like global setup copied across agents.",
  desiredState: "One portable core with target-specific capabilities kept separate.",
  boundaries: ["Do not change existing agent files", "Keep Engram available"],
  includeProfileSuggestions: false,
};

const completeProposal = [
  "## Executive assessment",
  "Keep the source intact.",
  "## Confirmed current state",
  "Confirmed.",
  "## Differences from the user's understanding",
  "None.",
  "## Conflicts and duplication",
  "None.",
  "## Desired-state gaps",
  "None.",
  "## Proposed source of truth",
  "Use the portable profile.",
  "## Proposed modular changes",
  "No changes.",
  "## Capabilities and target-specific exceptions",
  "Keep Engram target-specific.",
  "## Safe migration sequence",
  "Review first.",
  "## Missing evidence and questions",
  "None.",
].join("\n\n");

describe("harness assessment", () => {
  test("builds a goal-constrained prompt without unsolicited profiles", () => {
    const prompt = buildHarnessAssessmentPrompt(scan, intent);

    expect(prompt).toContain(intent.believedCurrentState);
    expect(prompt).toContain(intent.desiredState);
    expect(prompt).toContain("Do not propose additional profiles.");
    expect(prompt).toContain("/home/user/.codex/config.toml");
    expect(prompt).toContain("personal-finance-portfolio-manager");
    expect(prompt).toContain("gentle-ai-agent-builder");
    const evidence = JSON.parse(prompt.split("Scan evidence (JSON):\n")[1]);
    expect(evidence.skills).toEqual([expect.objectContaining({
      id: "personal-finance-portfolio-manager",
      targets: ["claude", "codex"],
      evidencePath: "/home/user/.claude/skills/personal-finance-portfolio-manager/SKILL.md",
    })]);
    expect(evidence.synthesisEvidence).toMatchObject({
      capabilities: [{ ref: "capability:codex:mcp:engram", id: "engram" }],
      targets: ["claude", "codex"],
    });
    expect(prompt).not.toContain("## Optional profile suggestions");
  });

  test("shows the exact nested JSON response shape", () => {
    const prompt = buildHarnessAssessmentPrompt(scan, intent);
    const skeleton = JSON.parse(
      prompt.split("Exact JSON skeleton:\n")[1].split("\n- `profileSynthesis`")[0],
    );

    expect(skeleton).toEqual({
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
    });
    expect(buildHarnessAssessmentPrompt(scan, { ...intent, includeProfileSuggestions: true }))
      .toContain('"optionalProfileSuggestions":"string"');
    expect(prompt).toContain("synthesis tags are informational and never authorize destructive migration");
  });

  test("allows profile suggestions only when explicitly requested", () => {
    const prompt = buildHarnessAssessmentPrompt(scan, {
      ...intent,
      includeProfileSuggestions: true,
    });

    expect(prompt).toContain("Profile suggestions requested: yes");
    expect(prompt).toContain("## Optional profile suggestions");
  });

  test("rejects incomplete assessment responses", async () => {
    const engine: GenerationEngine = {
      id: "opencode",
      label: "Fake OpenCode",
      available: () => true,
      generate: async () => ({ content: "Now let me inspect the files." }),
    };

    await expect(runHarnessAssessment(scan, intent, engine)).rejects.toThrow(
      "Assessment proposal is incomplete",
    );
    expect(missingAssessmentSections("## Executive assessment", false)).toContain(
      "Confirmed current state",
    );
    expect(missingAssessmentSections([
      "## Executive assessment",
      "",
      "## Confirmed current state",
      "Confirmed.",
    ].join("\n"), false)).toContain("Executive assessment");
  });

  test("parses the review into stable fact, inference, action, and unknown sections", () => {
    const parsed = parseStructuredAssessment(completeProposal, false);

    expect(parsed.executiveAssessment).toBe("Keep the source intact.");
    expect(parsed.facts.confirmedCurrentState).toBe("Confirmed.");
    expect(parsed.inferences.conflictsAndDuplication).toBe("None.");
    expect(parsed.actions.safeMigrationSequence).toBe("Review first.");
    expect(parsed.unknowns).toBe("None.");
    expect(parsed.optionalProfileSuggestions).toBeUndefined();
  });

  test("accepts and deterministically normalizes a complete JSON synthesis", async () => {
    const first = preferredJsonResponse();
    const second = structuredClone(first);
    second.profileSynthesis.artifacts.reverse();
    second.profileSynthesis.artifacts[0].evidenceRefs.reverse();
    second.profileSynthesis.capabilityRefs.reverse();
    const secondPersona = second.profileSynthesis.artifacts.find((item: any) => item.id === "Jarvis-Core");
    secondPersona.body = "Challenge assumptions.\n";
    secondPersona.tags.reverse();

    const [left, right] = await Promise.all([
      runHarnessAssessment(scan, intent, engineReturning(JSON.stringify(first))),
      runHarnessAssessment(scan, intent, engineReturning(JSON.stringify(second))),
    ]);

    expect(left.profileSynthesis).toMatchObject({
      schemaVersion: 1,
      artifacts: [
        { id: "jarvis-core", privacy: "private", exposure: "embed", tags: ["default", "jarvis", "persona"], body: "Challenge assumptions.\n" },
        { id: "safety", privacy: "local", exposure: "mention" },
      ],
      capabilityRefs: ["capability:codex:mcp:engram"],
      skillRefs: ["skill:codex:personal-finance-portfolio-manager"],
      targets: ["codex"],
    });
    expect(left.profileSynthesisDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(left.profileSynthesisDigest).toBe(right.profileSynthesisDigest);
    expect(left.synthesisDiagnostics).toEqual([]);
  });

  test("keeps preferred JSON without synthesis, old structured JSON, and Markdown valid", async () => {
    for (const content of [
      JSON.stringify({ schemaVersion: 1, assessment: structuredAssessment() }),
      JSON.stringify(structuredAssessment()),
      completeProposal,
    ]) {
      const result = await runHarnessAssessment(scan, intent, engineReturning(content));
      expect(result.structured.executiveAssessment).toBe("Keep the source intact.");
      expect(result.profileSynthesis).toBeUndefined();
      expect(result.synthesisDiagnostics).toEqual([]);
    }
  });

  test("rejects invalid synthesis atomically and persists diagnostics", async () => {
    const cases: Array<[string, (payload: any) => void]> = [
      ["duplicate id", (p) => p.artifacts.push({ ...p.artifacts[0], id: "jarvis-core" })],
      ["portable id", (p) => p.artifacts[0].id = "../jarvis"],
      ["artifact type", (p) => p.artifacts[0].type = "tool"],
      ["privacy", (p) => p.artifacts[0].privacy = "secret"],
      ["exposure", (p) => p.artifacts[0].exposure = "always"],
      ["tags array", (p) => p.artifacts[0].tags = "persona"],
      ["portable tag", (p) => p.artifacts[0].tags = ["../persona"]],
      ["canonical duplicate tag", (p) => p.artifacts[0].tags = ["Persona", "persona"]],
      ["evidenceRefs", (p) => delete p.artifacts[0].evidenceRefs],
      ["unknown evidence", (p) => p.artifacts[0].evidenceRefs = ["source:unknown"]],
      ["unknown capability", (p) => p.capabilityRefs = ["capability:codex:mcp:unknown"]],
      ["unknown skill", (p) => p.skillRefs = ["skill:codex:unknown"]],
      ["unknown target", (p) => p.targets = ["unknown"]],
      ["inline secret", (p) => p.artifacts[0].body = "API_TOKEN=raw-secret-value"],
      ["artifact description inline secret", (p) => p.artifacts[0].description = "PASSWORD=example-secret-value"],
      ["root description inline secret", (p) => p.description = "Portable profile. API_TOKEN=raw-secret-value"],
      ["description secret-like literal", (p) => p.artifacts[0].description = "Uses sk-proj-abcdefghijklmnopqrstuvwxyz012345"],
      ["root provider declaration", (p) => p.description = "Portable profile; provider=openai"],
      ["artifact ownership declaration", (p) => p.artifacts[0].description = "ownership: external"],
      ["body env declaration", (p) => p.artifacts[0].body = "env: API_TOKEN"],
      ["body path declaration", (p) => p.artifacts[0].body = "path=/tmp/secrets.json"],
      ["body target declaration", (p) => p.artifacts[0].body = "target: codex"],
      ["local absolute path", (p) => p.artifacts[0].body = "Read /Users/alice/.config/agent.json"],
      ["workspace absolute path", (p) => p.artifacts[0].body = "Read /workspace/private/agent.json"],
      ["arbitrary Unix absolute path", (p) => p.artifacts[0].body = "Read /data/private/agent.json"],
      ["JSON provider declaration", (p) => p.artifacts[0].body = '{"provider":"openai"}'],
      ...[["provider", "OpenAI"], ["owner", "Alice"], ["ownership", "external"], ["target", "Codex"], ["env", "production"], ["path", "config.json"]].map(([field, value]) => [
        `natural ${field} declaration`, (p: any) => p.artifacts[0].body = `The ${field} is ${value}.`,
      ] as [string, (payload: any) => void]),
      ["masked later secret", (p) => p.artifacts[0].body = "API_TOKEN=${env:API_TOKEN}\nPASSWORD=raw-secret-value"],
      ["JSON masked later secret", (p) => p.artifacts[0].body = 'API_TOKEN=${env:API_TOKEN}\n{"password":"raw-secret-value"}'],
      ...["password", "token", "API key", "secret", "credential"].map((field) => [
        `natural ${field} declaration`, (p: any) => p.artifacts[0].body = `Use \${env:API_TOKEN} elsewhere. The ${field} is hunter2.`,
      ] as [string, (payload: any) => void]),
      ["secret-like literal", (p) => p.artifacts[0].body = "Use sk-proj-abcdefghijklmnopqrstuvwxyz012345"],
      ...["env", "path", "provider", "ownership", "overrides"].map((field) => [
        `unknown field ${field}`,
        (p: any) => p.artifacts[0][field] = "forbidden",
      ] as [string, (payload: any) => void]),
    ];

    for (const [label, mutate] of cases) {
      const response = preferredJsonResponse();
      mutate(response.profileSynthesis);
      const result = await runHarnessAssessment(scan, intent, engineReturning(JSON.stringify(response)));
      expect([label, result.profileSynthesis]).toEqual([label, undefined]);
      expect([label, result.profileSynthesisDigest]).toEqual([label, undefined]);
      expect([label, result.synthesisDiagnostics.join(" ")]).not.toEqual([label, ""]);
    }

    const invalid = preferredJsonResponse();
    invalid.profileSynthesis.artifacts[0].provider = "invented";
    const result = await runHarnessAssessment(scan, intent, engineReturning(JSON.stringify(invalid)));
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-invalid-synthesis-"));
    try {
      const bundle = await writeAssessmentBundle(join(root, "review"), result);
      const persisted = JSON.parse(await readFile(bundle.files.structured, "utf8"));
      expect(persisted.profileSynthesis).toBeUndefined();
      expect(persisted.synthesisDiagnostics[0]).toContain("unknown field");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("allows conceptual operational prose and secret references", async () => {
    const response = preferredJsonResponse();
    response.profileSynthesis.description = "Use OAuth2 and explain provider tradeoffs without declaring configuration.";
    response.profileSynthesis.artifacts[0].description = "Explains environment and path concepts safely.";
    response.profileSynthesis.artifacts[0].body = "The provider and target are selected elsewhere. Read secrets from ${env:API_TOKEN}.\n";
    const result = await runHarnessAssessment(scan, intent, engineReturning(JSON.stringify(response)));
    expect(result.profileSynthesis).toBeDefined();
    expect(result.synthesisDiagnostics).toEqual([]);
  });

  test("rejects unknown fields in preferred and old structured assessment JSON", async () => {
    const preferred = preferredJsonResponse();
    (preferred as any).unexpected = true;
    await expect(runHarnessAssessment(scan, intent, engineReturning(JSON.stringify(preferred))))
      .rejects.toThrow("unknown field");
    const old = { ...structuredAssessment(), unexpected: true };
    await expect(runHarnessAssessment(scan, intent, engineReturning(JSON.stringify(old))))
      .rejects.toThrow("unknown field");
  });

  test("carries the raw proposal on every post-generation parse failure", async () => {
    for (const content of [
      '{"schemaVersion":1,"assessment":',
      JSON.stringify({
        schemaVersion: 1,
        assessment: { ...structuredAssessment(), confirmedCurrentState: "wrong nesting" },
      }),
    ]) {
      const error = await runHarnessAssessment(scan, intent, engineReturning(content)).catch((cause) => cause);

      expect(error).toBeInstanceOf(AssessmentProposalError);
      expect((error as AssessmentProposalError).proposal.content).toBe(content);
    }
  });

  test("does not attach a proposal to engine-generation failures", async () => {
    const failure = new Error("engine generation failed");
    const engine: GenerationEngine = {
      id: "codex",
      label: "Fake Codex",
      available: () => true,
      generate: async () => { throw failure; },
    };

    const error = await runHarnessAssessment(scan, intent, engine).catch((cause) => cause);
    expect(error).toBe(failure);
    expect(error).not.toBeInstanceOf(AssessmentProposalError);
  });

  test("flags persona claims unsupported by live evidence and premature apply commands", () => {
    const structured = parseStructuredAssessment(
      completeProposal
        .replace("Confirmed.", "Jarvis is active in every live agent.")
        .replace("No changes.", "Use a setting like `personaMode: \"disabled\"` to disable persona writes.")
        .replace("Review first.", "Run `gentlesmith sync --apply` everywhere."),
      false,
    );
    const evidence = {
      schemaVersion: 2,
      instructionOwnership: [{
        path: "/home/user/.codex/AGENTS.md",
        evidenceClass: "live-instruction",
        size: 10,
        sha256: "hash",
        fileIdentity: "1:1",
        markers: [],
        fingerprints: ["gentleman-senior-architect"],
        personaOwners: ["gentle-ai-gentleman"],
        hasPersonaConflict: false,
      }],
      gentlesmith: { profiles: [], targets: [], renderedOutputs: [] },
      gentleAi: { installedAgents: [], backups: [] },
      warnings: [],
    } as AssessmentEnvironmentEvidence;

    expect(structured.actions.proposedModularChanges).toContain("personaMode");
    expect(JSON.stringify(evidence).toLowerCase()).not.toContain("personamode");
    expect([
      ...structured.actions.proposedModularChanges.matchAll(
        /\b(?:setting|key|field|option)\b[^.\n`]*`([^`]+)`/gi,
      ),
    ]).toHaveLength(1);
    expect(validateStructuredAssessment(structured, evidence)).toEqual([
      "Confirmed state claims Jarvis is live, but no live instruction evidence has the Gentlesmith Jarvis owner.",
      "Migration proposes an apply command. Keep the assessment preview-only until conflicts are resolved per target.",
      "Proposal references unverified configuration key `personaMode`. Move it to missing evidence until the adapter verifies it.",
    ]);
  });

  test("does not conflate separate live facts with a rendered-preview paragraph", () => {
    const structured = parseStructuredAssessment(
      completeProposal.replace(
        "Confirmed.",
        [
          "- The Codex instruction file is live.",
          "",
          "- `.last-rendered/codex.md` contains the intended Jarvis preview.",
        ].join("\n"),
      ),
      false,
    );
    const evidence = {
      schemaVersion: 2,
      instructionOwnership: [],
      gentlesmith: { profiles: [], targets: [], renderedOutputs: [] },
      gentleAi: { installedAgents: [], backups: [] },
      warnings: [],
    } as AssessmentEnvironmentEvidence;

    expect(validateStructuredAssessment(structured, evidence)).toEqual([]);
  });

  test("flags an explicit claim that rendered output is the live applied configuration", () => {
    const structured = parseStructuredAssessment(
      completeProposal.replace(
        "Confirmed.",
        "`.last-rendered/codex.md` shows that Jarvis is live and applied.",
      ),
      false,
    );

    expect(validateStructuredAssessment(structured)).toContain(
      "Confirmed state treats rendered-preview evidence as live. Rendered output does not prove target application.",
    );
  });

  test.each([
    "The live Codex configuration comes from the `.last-rendered` preview.",
    "`.last-rendered/codex.md` is the canonical live configuration.",
  ])("flags affirmative rendered-preview live claims: %s", (claim) => {
    const structured = parseStructuredAssessment(completeProposal.replace("Confirmed.", claim), false);

    expect(validateStructuredAssessment(structured)).toContain(
      "Confirmed state treats rendered-preview evidence as live. Rendered output does not prove target application.",
    );
  });

  test.each([
    "The live Codex configuration was verified directly. The `.last-rendered` preview was inspected separately.",
    "The .last-rendered preview is cached. The live Codex configuration was verified separately.",
    "The live configuration was inspected directly. The .last-rendered file is only a preview.",
  ])("does not flag a live claim in a different sentence from the rendered preview: %s", (claim) => {
    const structured = parseStructuredAssessment(completeProposal.replace("Confirmed.", claim), false);

    expect(validateStructuredAssessment(structured)).toEqual([]);
  });

  test("does not flag an explicit denial that a rendered preview is live state", () => {
    const structured = parseStructuredAssessment(
      completeProposal.replace(
        "Confirmed.",
        "`.last-rendered/codex.md` is rendered evidence only, not canonical live state.",
      ),
      false,
    );

    expect(validateStructuredAssessment(structured)).toEqual([]);
  });

  test("writes the entire review into a new isolated bundle", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-assessment-"));
    const outDir = join(root, "review");
      const engine: GenerationEngine = {
        id: "codex",
        label: "Fake Codex",
        available: () => true,
        generate: async () => ({
          content: completeProposal,
          activity: [{ type: "tool", name: "read", status: "completed" }],
        }),
      };

    try {
      const result = await runHarnessAssessment(scan, intent, engine, { model: "test-model" });
      const bundle = await writeAssessmentBundle(outDir, result);

      expect(await readFile(bundle.files.proposal, "utf8")).toContain("Keep the source intact.");
      expect(JSON.parse(await readFile(bundle.files.structured, "utf8"))).toMatchObject({
        facts: { confirmedCurrentState: "Confirmed." },
        actions: { safeMigrationSequence: "Review first." },
      });
      expect(JSON.parse(await readFile(bundle.files.activity, "utf8"))).toEqual([
        { type: "tool", name: "read", status: "completed" },
      ]);
      expect(JSON.parse(await readFile(bundle.files.context, "utf8")).intent).toEqual(intent);
      expect(JSON.parse(await readFile(bundle.files.run, "utf8"))).toMatchObject({
        engine: "codex",
        appliedChanges: false,
        metrics: { model: "test-model" },
      });
      await expect(writeAssessmentBundle(outDir, result)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves context and prompt when the engine fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-assessment-failed-"));
    const outDir = join(root, "review");
    try {
      const prompt = buildHarnessAssessmentPrompt(scan, intent);
      const bundle = await writeFailedAssessmentBundle(outDir, {
        intent,
        scan,
        prompt,
        engine: "codex",
        model: "gpt-test",
        error: "usage limit reached",
      });

      expect(await readFile(bundle.files.prompt, "utf8")).toContain(intent.desiredState);
      expect(await readFile(bundle.files.proposal, "utf8")).toContain("usage limit reached");
      expect(JSON.parse(await readFile(bundle.files.structured, "utf8"))).toMatchObject({
        status: "failed",
        error: "usage limit reached",
      });
      expect(JSON.parse(await readFile(bundle.files.run, "utf8"))).toMatchObject({
        status: "failed",
        appliedChanges: false,
      });

      const incomplete = await writeFailedAssessmentBundle(join(root, "incomplete"), {
        intent, scan, prompt, engine: "codex", error: "missing sections",
        partialProposal: { engine: "codex", content: "## Executive assessment", activity: [], metrics: { durationMs: 1 } },
        incompleteProposal: true,
      });
      expect(await readFile(incomplete.files.proposal, "utf8")).toStartWith("# Incomplete assessment proposal\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

const structuredAssessment = () => parseStructuredAssessment(completeProposal, false);
function preferredJsonResponse(): any {
  return {
    schemaVersion: 1, assessment: structuredAssessment(),
    profileSynthesis: {
      schemaVersion: 1, description: "Portable Jarvis candidate.\r\n",
      artifacts: [
        {
          id: "Safety", type: "rule", description: "Safety behavior.", privacy: "local", exposure: "mention",
          body: "- Verify first.\r\n\r\n", evidenceRefs: ["intent:desired-state", "capability:codex:mcp:engram"],
          requires: { artifacts: ["JARVIS-CORE"], capabilities: ["engram"], skills: ["personal-finance-portfolio-manager"] },
        },
        { id: "Jarvis-Core", type: "context", description: "Core behavior.",
          tags: ["Persona", "jarvis", "default"], body: "Challenge assumptions.\r\n\r\n", evidenceRefs: ["intent:desired-state"] },
      ],
      capabilityRefs: ["capability:codex:mcp:engram"],
      skillRefs: ["skill:codex:personal-finance-portfolio-manager"],
      targets: ["codex"],
    },
  };
}
function engineReturning(content: string): GenerationEngine {
  return { id: "codex", label: "Fake Codex", available: () => true,
    generate: async () => ({ content }) };
}
