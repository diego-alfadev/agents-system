import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
    expect(prompt).not.toContain("## Optional profile suggestions");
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
