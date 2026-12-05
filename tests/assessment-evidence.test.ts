import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assessmentEvidenceNeedsRefresh,
  collectAssessmentEnvironmentEvidence,
} from "../src/application/assessment-evidence";
import type { ScanSetupResult } from "../src/application/scan-setup";

describe("assessment environment evidence", () => {
  test("refreshes persisted evidence that predates ownership classes", () => {
    expect(assessmentEvidenceNeedsRefresh(undefined)).toBe(true);
    expect(assessmentEvidenceNeedsRefresh({
      instructionOwnership: [{ path: "/old" }],
    } as never)).toBe(true);
    expect(assessmentEvidenceNeedsRefresh({
      schemaVersion: 2,
      instructionOwnership: [{
        evidenceClass: "live-instruction",
        personaOwners: [],
        fileIdentity: "1:1",
      }],
    } as never)).toBe(false);
  });

  test("detects competing persona ownership and runtime sources without secret values", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-assessment-evidence-"));
    const home = join(root, "home");
    const agentsPath = join(home, ".codex", "AGENTS.md");
    const backupDir = join(home, ".gentle-ai", "backups", "upgrade-1");

    try {
      await mkdir(join(home, ".codex"), { recursive: true });
      await mkdir(join(home, ".gentlesmith", "profiles"), { recursive: true });
      await mkdir(join(home, ".gentlesmith", "targets"), { recursive: true });
      await mkdir(join(home, ".gentlesmith", ".last-rendered"), { recursive: true });
      await mkdir(join(home, ".gentle-ai"), { recursive: true });
      await mkdir(backupDir, { recursive: true });

      await Bun.write(agentsPath, [
        "<!-- gentle-ai-overlay:gentlesmith -->",
        "Jarvis-style technical assistant.",
        "<!-- /gentle-ai-overlay:gentlesmith -->",
        "<!-- gentle-ai:persona -->",
        "Senior Architect, 15+ years experience, GDE & MVP.",
        "<!-- /gentle-ai:persona -->",
      ].join("\n"));
      await Bun.write(join(home, ".gentlesmith", "profiles", "jarvis.yaml"), [
        "name: jarvis",
        "description: Portable Jarvis",
        "include:",
        "  - persona/jarvis",
        "  - integrations/engram",
      ].join("\n"));
      await Bun.write(join(home, ".gentlesmith", "targets", "codex.yaml"), [
        "agent: codex",
        "profile: jarvis",
        "destination: ~/.codex/AGENTS.md",
        "mode: prepend",
        "enabled: true",
      ].join("\n"));
      await Bun.write(
        join(home, ".gentlesmith", ".last-rendered", "codex.md"),
        "Jarvis-style technical assistant.\n## Key Learnings\n",
      );
      await Bun.write(join(home, ".gentle-ai", "state.json"), JSON.stringify({
        installed_agents: ["codex"],
      }));
      await Bun.write(join(backupDir, "manifest.json"), JSON.stringify({
        created_at: "2026-01-01T00:00:00Z",
        created_by_version: "1.0.0",
        source: "upgrade",
        files: [{ original_path: agentsPath }],
      }));

      const scan: ScanSetupResult = {
        cwd: root,
        homeDir: home,
        candidates: [{
          path: agentsPath,
          kind: "generated",
          confidence: "high",
          recommended: false,
          reason: "managed markers",
          notes: [],
          sections: { import: 0, exclude: 0, review: 1, items: [] },
        }],
        capabilities: [],
        warnings: [],
        nextAction: {
          kind: "browse-manual",
          command: "gentlesmith browse",
          note: "Choose manually.",
        },
      };

      const evidence = await collectAssessmentEnvironmentEvidence(scan);

      expect(evidence.instructionOwnership[0].fingerprints).toEqual([
        "jarvis-persona",
        "gentleman-senior-architect",
      ]);
      expect(evidence.instructionOwnership[0]).toMatchObject({
        evidenceClass: "live-instruction",
        personaOwners: ["gentlesmith-jarvis", "gentle-ai-gentleman"],
        hasPersonaConflict: true,
      });
      expect(evidence.gentlesmith.profiles[0]).toMatchObject({
        name: "jarvis",
        include: ["persona/jarvis", "integrations/engram"],
      });
      expect(evidence.gentlesmith.profiles[0]).not.toHaveProperty("description");
      expect(JSON.stringify(evidence)).not.toContain("Portable Jarvis");
      expect(evidence.gentlesmith.targets[0]).toMatchObject({
        resolvedDestination: agentsPath,
        destinationFileIdentity: evidence.instructionOwnership[0].fileIdentity,
      });
      expect(evidence.gentleAi).toMatchObject({
        installedAgents: ["codex"],
        recordedPersona: undefined,
      });
      expect(evidence.gentleAi.backups[0].relevantPaths).toEqual([agentsPath]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
