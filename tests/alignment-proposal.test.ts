import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAlignmentProposal,
  type AlignmentProposalDependencies,
} from "../src/application/alignment-proposal";
import type { GenerationEngine } from "../src/application/generation-engine";

const completeAssessment = [
  "## Executive assessment",
  "Unify the personal harness around Jarvis.",
  "## Confirmed current state",
  "A legacy persona is live in Codex.",
  "## Differences from the user's understanding",
  "None.",
  "## Conflicts and duplication",
  "The legacy persona conflicts with Jarvis.",
  "## Desired-state gaps",
  "Jarvis is not live.",
  "## Proposed source of truth",
  "Use the modular Jarvis profile.",
  "## Proposed modular changes",
  "Replace only the owned persona.",
  "## Capabilities and target-specific exceptions",
  "Preserve native tools.",
  "## Safe migration sequence",
  "Review one target at a time.",
  "## Missing evidence and questions",
  "None.",
].join("\n\n");

describe("alignment proposal", () => {
  test("creates assessment and profile draft bundles without changing the live harness", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-alignment-proposal-"));
    const runtimeHome = join(root, "runtime");
    const packageRoot = join(root, "package");
    const homeDir = join(root, "home");
    const sourcePath = join(homeDir, ".codex", "AGENTS.md");
    const source = [
      "## Personality",
      "",
      "Senior Architect, 15+ years experience, GDE & MVP.",
      "",
    ].join("\n");

    try {
      await mkdir(join(runtimeHome, "profiles"), { recursive: true });
      await mkdir(join(runtimeHome, "fragments-local", "persona"), { recursive: true });
      await mkdir(join(packageRoot, "fragments", "integrations"), { recursive: true });
      await mkdir(join(homeDir, ".codex"), { recursive: true });
      await Bun.write(sourcePath, source);
      await Bun.write(join(runtimeHome, "profiles", "local-jarvis.yaml"), [
        "name: local-jarvis",
        "include:",
        "  - persona/jarvis",
        "  - integrations/engram",
        "",
      ].join("\n"));
      await Bun.write(
        join(runtimeHome, "fragments-local", "persona", "jarvis.md"),
        "# Jarvis\n\nChallenge weak assumptions.\n",
      );
      await Bun.write(
        join(packageRoot, "fragments", "integrations", "engram.md"),
        "# Engram\n\nUse persistent memory.\n",
      );

      const dependencies: AlignmentProposalDependencies = {
        scan: async () => ({
          cwd: root,
          homeDir,
          candidates: [],
          capabilities: [{
            id: "engram",
            kind: "mcp",
            target: "codex",
            sourcePath: join(homeDir, ".codex", "config.toml"),
            status: "detected",
          }],
          warnings: [],
          nextAction: {
            kind: "browse-manual",
            command: "gentlesmith browse",
            note: "Choose manually.",
          },
        }),
        collectEvidence: async () => ({
          schemaVersion: 2,
          instructionOwnership: [{
            path: sourcePath,
            evidenceClass: "live-instruction",
            size: source.length,
            sha256: sha256(source),
            fileIdentity: "1:1",
            markers: [],
            fingerprints: ["gentleman-senior-architect"],
            personaOwners: ["gentle-ai-gentleman"],
            hasPersonaConflict: false,
          }],
          gentlesmith: { profiles: [], targets: [], renderedOutputs: [] },
          gentleAi: { installedAgents: [], backups: [] },
          warnings: [],
        }),
        now: () => new Date("2026-06-14T10:00:00.000Z"),
        randomId: () => "test-run",
      };

      const result = await createAlignmentProposal({
        workspaceRoot: root,
        runtimeHome,
        packageRoot,
        profileName: "local-jarvis",
        draftName: "jarvis",
        intent: {
          believedCurrentState: "A legacy persona",
          desiredState: "One Jarvis profile",
          boundaries: ["Do not change live files"],
          includeProfileSuggestions: false,
        },
        engine: fakeEngine(),
        generationOptions: { model: "test-model" },
      }, dependencies);

      expect(result.draft.migrationPreviews.map((preview) => preview.target)).toEqual(["codex"]);
      expect(await readFile(sourcePath, "utf8")).toBe(source);
      expect(await readFile(join(result.assessmentDir, "assessment.json"), "utf8"))
        .toContain("Unify the personal harness around Jarvis.");
      expect(await readFile(join(result.draftDir, "gentlesmith.profile.yaml"), "utf8"))
        .toContain("name: jarvis");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps a failed assessment bundle for review without creating a draft", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-alignment-failed-"));
    const runtimeHome = join(root, "runtime");
    const packageRoot = join(root, "package");
    try {
      const dependencies: AlignmentProposalDependencies = {
        scan: async () => ({
          cwd: root,
          homeDir: root,
          candidates: [],
          capabilities: [],
          warnings: [],
          nextAction: {
            kind: "browse-manual",
            command: "gentlesmith browse",
            note: "Choose manually.",
          },
        }),
        collectEvidence: async () => ({
          schemaVersion: 2,
          instructionOwnership: [],
          gentlesmith: { profiles: [], targets: [], renderedOutputs: [] },
          gentleAi: { installedAgents: [], backups: [] },
          warnings: [],
        }),
        now: () => new Date("2026-06-14T11:00:00.000Z"),
        randomId: () => "failed-run",
      };
      const failingEngine: GenerationEngine = {
        id: "codex",
        label: "Failing Codex",
        available: () => true,
        generate: async () => {
          throw new Error("engine unavailable");
        },
      };

      await expect(createAlignmentProposal({
        workspaceRoot: root,
        runtimeHome,
        packageRoot,
        profileName: "local-jarvis",
        draftName: "jarvis",
        intent: {
          believedCurrentState: "Unknown",
          desiredState: "Jarvis",
          boundaries: [],
          includeProfileSuggestions: false,
        },
        engine: failingEngine,
      }, dependencies)).rejects.toThrow("Assessment attempt saved");

      const assessmentDir = join(
        root,
        ".gentlesmith-assessments",
        "2026-06-14T11-00-00-000Z-jarvis-failed-run",
      );
      expect(await readFile(join(assessmentDir, "assessment.json"), "utf8"))
        .toContain('"status": "failed"');
      await expect(readFile(join(
        root,
        ".gentlesmith-drafts",
        "2026-06-14T11-00-00-000Z-jarvis-failed-run",
        "gentlesmith.profile.yaml",
      ), "utf8")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("retains scan failures and refuses symlinked assessment roots", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-alignment-safety-"));
    const outside = await mkdtemp(join(tmpdir(), "gentlesmith-alignment-outside-"));
    const baseInput = {
      workspaceRoot: root,
      runtimeHome: join(root, "runtime"),
      packageRoot: join(root, "package"),
      profileName: "local-jarvis",
      draftName: "jarvis",
      intent: {
        believedCurrentState: "Unknown",
        desiredState: "Jarvis",
        boundaries: [],
        includeProfileSuggestions: false,
      },
      engine: fakeEngine(),
    };
    try {
      const failingDependencies: AlignmentProposalDependencies = {
        scan: async () => {
          throw new Error("scan failed");
        },
        collectEvidence: async () => {
          throw new Error("not reached");
        },
        now: () => new Date("2026-06-14T12:00:00.000Z"),
        randomId: () => "scan-failed",
      };
      await expect(createAlignmentProposal(
        baseInput,
        failingDependencies,
      )).rejects.toThrow("Alignment attempt saved");
      expect(await readFile(join(
        root,
        ".gentlesmith-assessments",
        "2026-06-14T12-00-00-000Z-jarvis-scan-failed",
        "assessment.json",
      ), "utf8")).toContain("scan failed");

      await rm(join(root, ".gentlesmith-assessments"), { recursive: true, force: true });
      await symlink(outside, join(root, ".gentlesmith-assessments"));
      await expect(createAlignmentProposal(baseInput, {
        ...failingDependencies,
        randomId: () => "unsafe-root",
      })).rejects.toThrow("symlinked output ancestor");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("removes assessment staging output when finalization fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-alignment-cleanup-"));
    const operationId = "2026-06-14T13-00-00-000Z-jarvis-collision";
    const assessmentRoot = join(root, ".gentlesmith-assessments");
    const finalDir = join(assessmentRoot, operationId);
    try {
      const dependencies: AlignmentProposalDependencies = {
        scan: async () => {
          await mkdir(finalDir, { recursive: true });
          throw new Error("scan failed after collision");
        },
        collectEvidence: async () => {
          throw new Error("not reached");
        },
        now: () => new Date("2026-06-14T13:00:00.000Z"),
        randomId: () => "collision",
      };

      await expect(createAlignmentProposal({
        workspaceRoot: root,
        runtimeHome: join(root, "runtime"),
        packageRoot: join(root, "package"),
        profileName: "local-jarvis",
        draftName: "jarvis",
        intent: {
          believedCurrentState: "Unknown",
          desiredState: "Jarvis",
          boundaries: [],
          includeProfileSuggestions: false,
        },
        engine: fakeEngine(),
      }, dependencies)).rejects.toThrow("EEXIST");

      expect((await readdir(assessmentRoot)).filter((name) => name.includes(".tmp-"))).toEqual([]);
      expect(await readdir(finalDir)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function fakeEngine(): GenerationEngine {
  return {
    id: "codex",
    label: "Test Codex",
    available: () => true,
    generate: async () => ({
      content: completeAssessment,
      usage: { totalTokens: 123 },
    }),
  };
}

function sha256(content: string): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}
