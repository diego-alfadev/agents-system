import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfileManifest } from "../src/domain/profile";
import { buildResourceGraph } from "../src/domain/resource-graph";
import { createProfileDraftFromAssessment } from "../src/application/profile-draft";

describe("assessment profile drafts", () => {
  test("promotes a legacy profile into an isolated self-contained v1 bundle", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-draft-"));
    const runtimeHome = join(root, "runtime");
    const packageRoot = join(root, "package");
    const assessmentDir = join(root, "assessment");
    const outDir = join(root, "draft");

    try {
      await mkdir(join(runtimeHome, "profiles"), { recursive: true });
      await mkdir(join(runtimeHome, "fragments-local", "persona"), { recursive: true });
      await mkdir(join(packageRoot, "fragments", "rules"), { recursive: true });
      await mkdir(join(packageRoot, "fragments", "integrations"), { recursive: true });
      await mkdir(assessmentDir, { recursive: true });

      await Bun.write(join(runtimeHome, "profiles", "local-owner.yaml"), [
        "name: local-owner",
        "description: Personal Jarvis baseline",
        "include:",
        "  - persona/jarvis",
        "  - rules/safety",
        "  - integrations/engram",
        "skills:",
        "  - personal-finance-portfolio-manager",
        "",
      ].join("\n"));
      await Bun.write(
        join(runtimeHome, "fragments-local", "persona", "jarvis.md"),
        "# Persona\n\nBe precise and challenge weak assumptions.\n",
      );
      await Bun.write(
        join(packageRoot, "fragments", "rules", "safety.md"),
        "# Safety\n\nAsk before irreversible actions.\n",
      );
      await Bun.write(
        join(packageRoot, "fragments", "integrations", "engram.md"),
        "# Engram\n\nUse persistent memory when available.\n",
      );
      await mkdir(join(root, ".codex"), { recursive: true });
      await mkdir(join(root, ".claude"), { recursive: true });
      await mkdir(join(root, ".codex", "skills", "personal-finance-portfolio-manager"), { recursive: true });
      await Bun.write(
        join(root, ".codex", "skills", "personal-finance-portfolio-manager", "SKILL.md"),
        "# Personal Finance & Portfolio Manager\n",
      );
      await mkdir(join(root, ".config", "gentle-ai"), { recursive: true });
      await Bun.write(join(root, ".config", "gentle-ai", "custom-agents.json"), JSON.stringify({
        version: 1,
        agents: [{
          name: "personal-finance-portfolio-manager",
          generation_engine: "claude-code",
          installed_agents: ["codex"],
        }],
      }));
      await Bun.write(join(root, ".codex", "AGENTS.md"), [
        "## Rules",
        "",
        "Keep answers short.",
        "",
        "```markdown",
        "## Personality",
        "Example only; preserve this fenced content.",
        "```not-a-closing-fence",
        "## Personality",
        "Still fenced; preserve this too.",
        "```",
        "",
        "## Persona Scope Notes",
        "",
        "Preserve unknown scope notes.",
        "",
        "## Personality",
        "",
        "Senior Architect, 15+ years experience, GDE & MVP.",
        "",
        "## Contextual Skill Loading (MANDATORY)",
        "",
        "Load the matching skill.",
        "",
        "<!-- gentle-ai:engram-protocol -->",
        "Keep persistent memory.",
        "<!-- /gentle-ai:engram-protocol -->",
        "",
        "<!-- gentle-ai:sdd-orchestrator -->",
        "Keep Codex SDD orchestration.",
        "<!-- /gentle-ai:sdd-orchestrator -->",
        "",
      ].join("\n"));
      await Bun.write(join(root, ".claude", "CLAUDE.md"), [
        "<!-- gentle-ai-overlay:gentlesmith -->",
        "Old Jarvis overlay.",
        "<!-- /gentle-ai-overlay:gentlesmith -->",
        "",
        "<!-- gentle-ai:sdd-orchestrator -->",
        "Keep SDD orchestration.",
        "<!-- /gentle-ai:sdd-orchestrator -->",
        "",
        "<!-- gentle-ai:persona -->",
        "Senior Architect, 15+ years experience, GDE & MVP.",
        "<!-- /gentle-ai:persona -->",
        "",
        "## Personality",
        "",
        "Senior Architect, 15+ years experience, GDE & MVP.",
        "",
      ].join("\n"));
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify({
        intent: {
          believedCurrentState: "A copied setup",
          desiredState: "One portable Jarvis profile",
          boundaries: ["No live writes"],
          includeProfileSuggestions: false,
        },
        scan: {
          cwd: root,
          homeDir: root,
          candidates: [],
          capabilities: [
            {
              id: "engram",
              kind: "mcp",
              target: "codex",
              sourcePath: join(root, ".codex", "config.toml"),
              status: "detected",
            },
            {
              id: "engram",
              kind: "mcp",
              target: "claude",
              sourcePath: join(root, ".claude", "mcp", "engram.json"),
              status: "detected",
            },
            {
              id: "notify",
              kind: "hook",
              target: "codex",
              sourcePath: join(root, ".codex", "config.toml"),
              status: "detected",
            },
            {
              id: "unrelated",
              kind: "plugin",
              target: "cursor",
              sourcePath: join(root, ".cursor", "config.json"),
              status: "detected",
            },
          ],
          warnings: [],
          nextAction: {
            kind: "browse-manual",
            command: "gentlesmith browse",
            note: "Choose manually.",
          },
        },
        environmentEvidence: {
          schemaVersion: 2,
          instructionOwnership: [
            {
              path: join(root, ".codex", "AGENTS.md"),
              evidenceClass: "live-instruction",
              size: 10,
              sha256: "codex",
              fileIdentity: "1:1",
              markers: [],
              fingerprints: ["gentleman-senior-architect"],
              personaOwners: ["gentle-ai-gentleman"],
              hasPersonaConflict: false,
            },
            {
              path: join(root, ".claude", "CLAUDE.md"),
              evidenceClass: "live-instruction",
              size: 10,
              sha256: "claude",
              fileIdentity: "1:2",
              markers: [],
              fingerprints: ["jarvis-persona", "gentleman-senior-architect"],
              personaOwners: ["gentlesmith-jarvis", "gentle-ai-gentleman"],
              hasPersonaConflict: true,
            },
          ],
          gentlesmith: { profiles: [], targets: [], renderedOutputs: [] },
          gentleAi: { installedAgents: [] },
          warnings: [],
        },
      }, null, 2));

      const result = await createProfileDraftFromAssessment({
        assessmentDir,
        profileName: "local-owner",
        draftName: "jarvis",
        outDir,
        runtimeHome,
        packageRoot,
      });

      expect(result.wroteFiles).toBe(true);
      expect(result.liveFilesChanged).toBe(false);
      expect(result.targets).toEqual(["claude", "codex"]);
      expect(result.previews.map((preview) => preview.target)).toEqual(["claude", "codex"]);
      expect(result.capabilities).toEqual([
        {
          id: "engram",
          type: "mcp",
          ownership: "external",
          portability: "snapshot",
          targets: ["claude", "codex"],
        },
      ]);
      expect(result.unassignedCapabilities).toEqual([
        { id: "notify", kind: "hook", target: "codex" },
        { id: "unrelated", kind: "plugin", target: "cursor" },
      ]);
      expect(result.skills).toEqual([expect.objectContaining({
        id: "personal-finance-portfolio-manager",
        provider: "gentle-ai-agent-builder",
        ownership: "external",
        portability: "snapshot",
        privacy: "private",
        targets: ["codex"],
        overrides: expect.objectContaining({
          generationEngine: "claude-code",
        }),
      })]);
      expect(result.capabilityReview).toEqual([
        {
          id: "notify",
          kind: "hook",
          target: "codex",
          disposition: "target-native",
          recommendation: "preserve",
        },
        {
          id: "unrelated",
          kind: "plugin",
          target: "cursor",
          disposition: "target-native",
          recommendation: "preserve",
        },
      ]);
      expect(result.personaReview).toEqual([
        {
          target: "claude",
          path: join(root, ".claude", "CLAUDE.md"),
          owners: ["gentlesmith-jarvis", "gentle-ai-gentleman"],
          status: "conflict",
        },
        {
          target: "codex",
          path: join(root, ".codex", "AGENTS.md"),
          owners: ["gentle-ai-gentleman"],
          status: "missing-desired",
        },
      ]);
      expect(result.migrationReadiness).toEqual([
        {
          target: "claude",
          status: "blocked-persona-ownership",
          reason: "Jarvis and another persona are both live.",
        },
        {
          target: "codex",
          status: "blocked-persona-ownership",
          reason: "A different persona is live; prepending Jarvis would create a conflict.",
        },
      ]);
      expect(result.migrationPreviews.map((preview) => preview.target)).toEqual(["claude", "codex"]);
      const claudeMigration = await readFile(join(outDir, "migration-previews", "claude.md"), "utf8");
      expect(claudeMigration).toContain("Be precise and challenge weak assumptions.");
      expect(claudeMigration).toContain("Keep SDD orchestration.");
      expect(claudeMigration).not.toContain("gentle-ai:persona");
      expect(claudeMigration).not.toContain("Senior Architect, 15+ years experience, GDE & MVP.");
      expect(claudeMigration).not.toContain("Old Jarvis overlay.");
      expect(claudeMigration).not.toContain("## Personality");
      const codexMigration = await readFile(join(outDir, "migration-previews", "codex.md"), "utf8");
      expect(codexMigration).toContain("Be precise and challenge weak assumptions.");
      expect(codexMigration).toContain("Keep answers short.");
      expect(codexMigration).toContain("Example only; preserve this fenced content.");
      expect(codexMigration).toContain("Still fenced; preserve this too.");
      expect(codexMigration).toContain("Preserve unknown scope notes.");
      expect(codexMigration).toContain("Load the matching skill.");
      expect(codexMigration).toContain("Keep persistent memory.");
      expect(codexMigration).toContain("Keep Codex SDD orchestration.");
      expect(codexMigration).not.toContain("Senior Architect, 15+ years experience, GDE & MVP.");

      const manifestPath = join(outDir, "gentlesmith.profile.yaml");
      const manifest = await loadProfileManifest(manifestPath);
      expect(manifest.name).toBe("jarvis");
      expect(manifest.artifacts.map((artifact) => artifact.ref)).toEqual([
        "artifacts/context/persona/jarvis.md",
        "artifacts/rules/safety.md",
        "artifacts/capabilities/engram.md",
      ]);
      expect(manifest.targets && Object.keys(manifest.targets)).toEqual(["claude", "codex"]);

      const graph = await buildResourceGraph(manifest, { baseDir: outDir });
      expect(graph.nodes.map((node) => node.artifact.name)).toEqual(["jarvis", "safety", "engram"]);
      expect(await readFile(join(outDir, "previews", "codex.md"), "utf8"))
        .toContain("gentlesmith-preview target=codex");
      const review = JSON.parse(await readFile(join(outDir, "draft-review.json"), "utf8"));
      expect(review.appliedChanges).toBe(false);
      expect(review.unassignedCapabilities).toHaveLength(2);
      expect(review.migrationPreviews.every((item: { sourceSha256?: string }) =>
        /^[a-f0-9]{64}$/.test(item.sourceSha256 ?? "")
      )).toBe(true);
      expect(await readFile(join(runtimeHome, "profiles", "local-owner.yaml"), "utf8"))
        .toContain("name: local-owner");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("previews the draft without writing any bundle files", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-draft-preview-"));
    const runtimeHome = join(root, "runtime");
    const packageRoot = join(root, "package");
    const assessmentDir = join(root, "assessment");
    const outDir = join(root, "draft");

    try {
      await mkdir(join(runtimeHome, "profiles"), { recursive: true });
      await mkdir(join(packageRoot, "fragments", "rules"), { recursive: true });
      await mkdir(assessmentDir, { recursive: true });
      await Bun.write(
        join(runtimeHome, "profiles", "base.yaml"),
        "name: base\ninclude:\n  - rules/safety\n",
      );
      await Bun.write(
        join(packageRoot, "fragments", "rules", "safety.md"),
        "# Safety\n\nVerify before changing files.\n",
      );
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify({
        intent: {
          believedCurrentState: "One setup",
          desiredState: "One profile",
          boundaries: [],
          includeProfileSuggestions: false,
        },
        scan: {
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
        },
      }));

      const result = await createProfileDraftFromAssessment({
        assessmentDir,
        profileName: "base",
        draftName: "jarvis",
        outDir,
        runtimeHome,
        packageRoot,
        dryRun: true,
      });

      expect(result.wroteFiles).toBe(false);
      await expect(readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("exposes the safe draft flow through coach", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-draft-cli-"));
    const runtimeHome = join(root, "runtime");
    const assessmentDir = join(root, "assessment");
    const outDir = join(root, "draft");

    try {
      await mkdir(join(runtimeHome, "profiles"), { recursive: true });
      await mkdir(assessmentDir, { recursive: true });
      await Bun.write(
        join(runtimeHome, "profiles", "base.yaml"),
        "name: base\ninclude:\n  - rules/safety\n  - integrations/engram\n",
      );
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify({
        intent: {
          believedCurrentState: "One setup",
          desiredState: "One reviewed Jarvis profile",
          boundaries: ["No live writes"],
          includeProfileSuggestions: false,
        },
        scan: {
          cwd: root,
          homeDir: root,
          candidates: [],
          capabilities: [{
            id: "engram",
            kind: "mcp",
            target: "codex",
            sourcePath: join(root, ".codex", "config.toml"),
            status: "detected",
          }],
          warnings: [],
          nextAction: {
            kind: "browse-manual",
            command: "gentlesmith browse",
            note: "Choose manually.",
          },
        },
      }));

      const result = Bun.spawnSync({
        cmd: [
          "bun",
          "run",
          join(import.meta.dir, "..", "bin", "distribute.ts"),
          "coach",
          "draft",
          "--from",
          assessmentDir,
          "--profile",
          "base",
          "--name",
          "jarvis",
          "--out",
          outDir,
        ],
        env: {
          ...process.env,
          GENTLESMITH_HOME: runtimeHome,
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("Jarvis draft ready for review");
      expect(result.stdout.toString()).toContain("No live agent files were changed");
      expect(await readFile(join(outDir, "previews", "codex.md"), "utf8"))
        .toContain("# Gentlesmith Profile: jarvis");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects traversal in profiles, fragments, and detected targets", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-draft-traversal-"));
    const runtimeHome = join(root, "runtime");
    const packageRoot = join(root, "package");
    const assessmentDir = join(root, "assessment");

    try {
      await mkdir(join(runtimeHome, "profiles"), { recursive: true });
      await mkdir(assessmentDir, { recursive: true });
      await Bun.write(
        join(runtimeHome, "profiles", "unsafe.yaml"),
        "name: unsafe\ninclude:\n  - ../../outside\n",
      );
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify({
        scan: {
          cwd: root,
          homeDir: root,
          candidates: [],
          capabilities: [{
            id: "engram",
            kind: "mcp",
            target: "../../.codex/AGENTS",
            sourcePath: "x",
            status: "detected",
          }],
          warnings: [],
          nextAction: {
            kind: "browse-manual",
            command: "gentlesmith browse",
            note: "Choose manually.",
          },
        },
      }));

      await expect(createProfileDraftFromAssessment({
        assessmentDir,
        profileName: "unsafe",
        draftName: "jarvis",
        outDir: join(root, "draft"),
        runtimeHome,
        packageRoot,
      })).rejects.toThrow("detected target");

      const context = JSON.parse(await readFile(join(assessmentDir, "assessment-context.json"), "utf8"));
      context.scan.capabilities[0].target = "codex";
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify(context));
      await expect(createProfileDraftFromAssessment({
        assessmentDir,
        profileName: "unsafe",
        draftName: "jarvis",
        outDir: join(root, "draft"),
        runtimeHome,
        packageRoot,
      })).rejects.toThrow("portable relative");

      await expect(createProfileDraftFromAssessment({
        assessmentDir,
        profileName: "../unsafe",
        draftName: "jarvis",
        outDir: join(root, "draft"),
        runtimeHome,
        packageRoot,
      })).rejects.toThrow("profileName");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("defaults machine-local fragments to private and rejects duplicate capability ids", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-draft-private-"));
    const runtimeHome = join(root, "runtime");
    const packageRoot = join(root, "package");
    const assessmentDir = join(root, "assessment");
    const outDir = join(root, "draft");

    try {
      await mkdir(join(runtimeHome, "profiles"), { recursive: true });
      await mkdir(join(runtimeHome, "fragments-local", "integrations"), { recursive: true });
      await mkdir(assessmentDir, { recursive: true });
      await Bun.write(
        join(runtimeHome, "profiles", "base.yaml"),
        "name: base\ninclude:\n  - integrations/engram\n",
      );
      await Bun.write(
        join(runtimeHome, "fragments-local", "integrations", "engram.md"),
        "# Local Engram\n\nMachine-specific setup.\n",
      );
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify({
        scan: {
          cwd: root,
          homeDir: root,
          candidates: [],
          capabilities: [
            { id: "engram", kind: "mcp", target: "codex", sourcePath: "a", status: "detected" },
            { id: "engram", kind: "plugin", target: "claude", sourcePath: "b", status: "detected" },
          ],
          warnings: [],
          nextAction: {
            kind: "browse-manual",
            command: "gentlesmith browse",
            note: "Choose manually.",
          },
        },
      }));

      await expect(createProfileDraftFromAssessment({
        assessmentDir,
        profileName: "base",
        draftName: "jarvis",
        outDir,
        runtimeHome,
        packageRoot,
      })).rejects.toThrow("conflicting detected types");

      const context = JSON.parse(await readFile(join(assessmentDir, "assessment-context.json"), "utf8"));
      context.scan.capabilities = context.scan.capabilities.slice(0, 1);
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify(context));
      await createProfileDraftFromAssessment({
        assessmentDir,
        profileName: "base",
        draftName: "jarvis",
        outDir,
        runtimeHome,
        packageRoot,
      });
      const manifest = await loadProfileManifest(join(outDir, "gentlesmith.profile.yaml"));
      const graph = await buildResourceGraph(manifest, { baseDir: outDir });
      expect(graph.nodes[0].artifact.privacy).toBe("private");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects local fragment symlinks that escape the approved root", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-draft-symlink-"));
    const runtimeHome = join(root, "runtime");
    const packageRoot = join(root, "package");
    const assessmentDir = join(root, "assessment");
    const outside = join(root, "outside.md");

    try {
      await mkdir(join(runtimeHome, "profiles"), { recursive: true });
      await mkdir(join(runtimeHome, "fragments-local", "rules"), { recursive: true });
      await mkdir(assessmentDir, { recursive: true });
      await Bun.write(join(runtimeHome, "profiles", "base.yaml"), "name: base\ninclude:\n  - rules/safety\n");
      await Bun.write(outside, "# Outside\n\nMust not be imported.\n");
      await symlink(outside, join(runtimeHome, "fragments-local", "rules", "safety.md"));
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify({
        scan: {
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
        },
      }));

      await expect(createProfileDraftFromAssessment({
        assessmentDir,
        profileName: "base",
        draftName: "jarvis",
        outDir: join(root, "draft"),
        runtimeHome,
        packageRoot,
      })).rejects.toThrow("legacy fragment must remain inside");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects output paths beneath symlinked ancestors", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-draft-output-symlink-"));
    const runtimeHome = join(root, "runtime");
    const packageRoot = join(root, "package");
    const assessmentDir = join(root, "assessment");
    const outside = join(root, "outside");
    const linked = join(root, "linked");

    try {
      await mkdir(join(runtimeHome, "profiles"), { recursive: true });
      await mkdir(join(packageRoot, "fragments", "rules"), { recursive: true });
      await mkdir(assessmentDir, { recursive: true });
      await mkdir(join(outside, "existing"), { recursive: true });
      await symlink(outside, linked);
      await Bun.write(join(runtimeHome, "profiles", "base.yaml"), "name: base\ninclude:\n  - rules/safety\n");
      await Bun.write(join(packageRoot, "fragments", "rules", "safety.md"), "# Safety\n\nVerify first.\n");
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify({
        scan: {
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
        },
      }));

      await expect(createProfileDraftFromAssessment({
        assessmentDir,
        profileName: "base",
        draftName: "jarvis",
        outDir: join(linked, "existing", "draft"),
        runtimeHome,
        packageRoot,
      })).rejects.toThrow("symlinked output ancestor");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
