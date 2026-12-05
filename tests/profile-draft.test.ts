import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfileManifest } from "../src/domain/profile";
import { buildResourceGraph } from "../src/domain/resource-graph";
import { createProfileDraftFromAssessment, decomposeUnmarkedGentlemanPersona } from "../src/application/profile-draft";
import { compareProfileManifests } from "../src/application/profile-comparison";

const frontierFixture = join(import.meta.dir, "fixtures", "assessment-synthesis", "jarvis-frontier-v1");
// docs/benchmarks/ holds the owner's private Jarvis bundles; it is never committed,
// so the comparison against it runs only on a machine that has a local copy.
const privateReferenceProfile = join(import.meta.dir, "..", "docs", "benchmarks", "jarvis-reference-bundle", "gentlesmith.profile.yaml");

describe("assessment profile drafts", () => {
  test("compiles frozen synthesis into a deterministic reviewable Profile v1 candidate", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-synthesis-draft-"));
    const create = (outDir: string) => createProfileDraftFromAssessment({
      assessmentDir: frontierFixture, profileName: "unused", draftName: "jarvis-frontier", outDir,
      runtimeHome: join(root, "absent-runtime"), packageRoot: join(root, "absent-package"),
    });
    try {
      const leftDir = join(root, "left");
      const rightDir = join(root, "right");
      const [left, right] = await Promise.all([create(leftDir), create(rightDir)]);
      expect(left.draftSource).toBe("assessment-synthesis");
      expect(left.targets).toEqual(["claude", "codex"]);
      expect(left.migrationPreviews).toEqual([]);
      expect(left.personaReview).toEqual([]);
      expect(await bundleBytes(leftDir)).toEqual(await bundleBytes(rightDir));
      expect(right.draftSource).toBe(left.draftSource);

      const manifest = await loadProfileManifest(left.manifestPath);
      expect(manifest.description).toBe("Portable operating-partner frontier fixture.");
      expect(manifest.artifacts.map(({ ref, exposure }) => [ref, exposure])).toEqual([
        ["artifacts/rules/collaboration.md", "embed"],
        ["artifacts/workflows/focus-and-scope.md", "embed"],
        ["artifacts/context/jarvis-core.md", "embed"],
        ["artifacts/context/learning-partner.md", "embed"],
        ["artifacts/workflows/profile-derivation.md", "none"],
        ["artifacts/rules/safety.md", "embed"],
      ]);
      expect(manifest.capabilities?.map(({ id, type, targets }) => ({ id, type, targets }))).toEqual([
        { id: "context7", type: "mcp", targets: ["codex"] },
        { id: "engram", type: "mcp", targets: ["codex"] },
      ]);
      expect(manifest.skills).toEqual([expect.objectContaining({ id: "cognitive-doc-design", targets: ["codex"] })]);
      expect(await readFile(join(leftDir, "artifacts", "context", "jarvis-core.md"), "utf8"))
        .toContain("Challenge weak assumptions");
      const graph = await buildResourceGraph(manifest, { baseDir: leftDir });
      expect(graph.nodes.find(({ id }) => id === "jarvis-core")?.artifact.tags)
        .toEqual(["default", "jarvis", "persona"]);
      expect(JSON.stringify({ capabilities: manifest.capabilities, skills: manifest.skills })).not.toMatch(/fixture|sourcePath|overrides/);
      const review = JSON.parse(await readFile(join(leftDir, "draft-review.json"), "utf8"));
      expect(review).toMatchObject({ draftSource: "assessment-synthesis", assessmentDigest: expect.stringMatching(/^[a-f0-9]{64}$/), appliedChanges: false });
      expect(review.evidenceRefs).toContain("skill:codex:cognitive-doc-design");
      expect(review.artifactEvidence).toHaveLength(6);
      expect(JSON.stringify(await bundleBytes(leftDir))).not.toContain("/fixture/home");
      const cliDir = join(root, "cli");
      const cli = Bun.spawnSync({
        cmd: ["bun", "run", join(import.meta.dir, "..", "bin", "distribute.ts"), "coach", "draft",
          "--from", frontierFixture, "--name", "jarvis-frontier", "--out", cliDir],
        stdout: "pipe", stderr: "pipe",
      });
      expect(cli.exitCode).toBe(0);
      expect(cli.stdout.toString()).toContain("Draft source: assessment-synthesis");
      expect(await bundleBytes(cliDir)).toEqual(await bundleBytes(leftDir));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!existsSync(privateReferenceProfile))("compares a frozen synthesis draft against the private Jarvis reference", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-synthesis-compare-"));
    try {
      const draft = await createProfileDraftFromAssessment({
        assessmentDir: frontierFixture, profileName: "unused", draftName: "jarvis-frontier", outDir: join(root, "draft"),
        runtimeHome: join(root, "absent-runtime"), packageRoot: join(root, "absent-package"),
      });
      const comparison = await compareProfileManifests({
        referencePath: privateReferenceProfile,
        candidatePath: draft.manifestPath,
      });
      expect(comparison.status).toBe("candidate-has-gaps");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a retry reclaims the empty reservation left by a draft that died before publishing", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-stale-reservation-"));
    const outDir = join(root, "draft");
    const marker = join(root, ".draft.gentlesmith-reservation");
    const create = () => createProfileDraftFromAssessment({
      assessmentDir: frontierFixture, profileName: "unused", draftName: "jarvis-frontier", outDir,
      runtimeHome: join(root, "absent-runtime"), packageRoot: join(root, "absent-package"),
    });
    try {
      const exited = Bun.spawn(["true"]);
      await exited.exited;
      await mkdir(outDir);
      await writeFile(marker, `${exited.pid}\n`);

      await create();

      expect(existsSync(join(outDir, "gentlesmith.profile.yaml"))).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an empty destination reserved by a live process or by nobody is never reclaimed", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-live-reservation-"));
    const create = (outDir: string) => createProfileDraftFromAssessment({
      assessmentDir: frontierFixture, profileName: "unused", draftName: "jarvis-frontier", outDir,
      runtimeHome: join(root, "absent-runtime"), packageRoot: join(root, "absent-package"),
    });
    try {
      const held = join(root, "held");
      await mkdir(held);
      await writeFile(join(root, ".held.gentlesmith-reservation"), `${process.pid}\n`);
      await expect(create(held)).rejects.toThrow("Refusing to overwrite");
      expect(await readdir(held)).toEqual([]);

      const foreign = join(root, "foreign");
      await mkdir(foreign);
      await expect(create(foreign)).rejects.toThrow("Refusing to overwrite");
      expect(await readdir(foreign)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("assessment digest canonically attests assessment and frozen evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-assessment-digest-"));
    const create = async (assessmentDir: string, name: string) => {
      const outDir = join(root, `out-${name}`);
      await createProfileDraftFromAssessment({ assessmentDir, profileName: "unused", draftName: "jarvis-frontier",
        outDir, runtimeHome: join(root, "absent-runtime"), packageRoot: join(root, "absent-package") });
      return JSON.parse(await readFile(join(outDir, "draft-review.json"), "utf8")).assessmentDigest;
    };
    try {
      const baseline = await create(frontierFixture, "baseline");
      const semantic = await fixtureVariant(root, "semantic", ({ assessment, context }) => {
        reverseObjectKeys(assessment);
        assessment.profileSynthesis.artifacts.reverse();
        assessment.profileSynthesis.capabilityRefs.reverse();
        assessment.profileSynthesis.targets.reverse();
        for (const artifact of assessment.profileSynthesis.artifacts) artifact.body = artifact.body.replace(/\n/g, "\r\n");
        context.scan.capabilities.reverse();
        context.scan.homeDir = "/another/home";
        for (const capability of context.scan.capabilities) capability.sourcePath = `/another/home/${capability.id}`;
      });
      expect(await create(semantic, "semantic")).toBe(baseline);
      const orderedSources = await fixtureVariant(root, "ordered-sources", ({ context }) => {
        context.scan.candidates.push({ ...context.scan.candidates[0], path: "/first/local/path", kind: "generated", reason: "second source" });
      });
      const reorderedSources = await fixtureVariant(root, "reordered-sources", ({ context }) => {
        context.scan.candidates.push({ ...context.scan.candidates[0], path: "/other/local/path", kind: "generated", reason: "second source" });
        context.scan.candidates.reverse();
      });
      expect(await create(reorderedSources, "reordered-sources")).toBe(await create(orderedSources, "ordered-sources"));
      const assessmentDrift = await fixtureVariant(root, "assessment-drift", ({ assessment }) => {
        assessment.executiveAssessment += " Preserve a new constraint.";
      });
      expect(await create(assessmentDrift, "assessment-drift")).not.toBe(baseline);
      const evidenceDrift = await fixtureVariant(root, "evidence-drift", ({ context }) => {
        context.scan.capabilities.push({ id: "notify", kind: "hook", target: "codex", sourcePath: "/ignored/local/path", status: "detected" });
      });
      expect(await create(evidenceDrift, "evidence-drift")).not.toBe(baseline);
      const reasonDrift = await fixtureVariant(root, "reason-drift", ({ context }) => {
        context.scan.candidates[0].reason = "different frozen source authority";
      });
      expect(await create(reasonDrift, "reason-drift")).not.toBe(baseline);
      const volatileA = await fixtureVariant(root, "volatile-a", ({ context }) => {
        Object.assign(context.scan, { capturedAt: "2026-01-01T00:00:00Z", runDurationMs: 1, warnings: ["beta\r\n", "alpha"] });
      });
      const volatileB = await fixtureVariant(root, "volatile-b", ({ context }) => {
        Object.assign(context.scan, { capturedAt: "2027-01-01T00:00:00Z", runDurationMs: 999, warnings: ["alpha", "beta\n"] });
      });
      expect(await create(volatileA, "volatile-a")).toBe(await create(volatileB, "volatile-b"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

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
        "  - persona/karpathy-guidelines",
        "  - persona/learning-coach",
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
        join(runtimeHome, "fragments-local", "persona", "karpathy-guidelines.md"),
        "# Guidelines\n\nPrefer direct implementation feedback.\n",
      );
      await Bun.write(
        join(runtimeHome, "fragments-local", "persona", "learning-coach.md"),
        "# Learning Coach\n\nExplain one useful concept at a time.\n",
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
        "\uFEFF",
        "<!-- gentle-ai-overlay:gentlesmith -->",
        "Old Jarvis overlay.",
        "<!-- /gentle-ai-overlay:gentlesmith -->",
        "",
        "<!-- gentle-ai:sdd-orchestrator -->",
        "Keep SDD orchestration.",
        "<!-- /gentle-ai:sdd-orchestrator -->",
        "",
        "<!-- gentle-ai:persona -->",
        "Senior Architect, 15+ years experience, GDE & MVP.  ",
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

      const claudeSource = join(root, ".claude", "CLAUDE.md");
      const validClaude = await readFile(claudeSource);
      const markerOffset = validClaude.indexOf(Buffer.from("Senior Architect"));
      await Bun.write(claudeSource, Buffer.concat([
        validClaude.subarray(0, markerOffset), Buffer.from([0xff]), validClaude.subarray(markerOffset),
      ]));
      await expect(createProfileDraftFromAssessment({
        assessmentDir, profileName: "local-owner", draftName: "jarvis", outDir,
        runtimeHome, packageRoot,
      })).rejects.toThrow("valid UTF-8");
      await Bun.write(claudeSource, validClaude);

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
      for (const target of ["claude", "codex"]) {
        expect((await stat(join(outDir, "migration-previews", `${target}.md`))).mode & 0o077).toBe(0);
      }
      expect((await stat(join(outDir, "migration-previews"))).mode & 0o077).toBe(0);
      const claudeMigration = await readFile(join(outDir, "migration-previews", "claude.md"), "utf8");
      expect(claudeMigration).toContain("Be precise and challenge weak assumptions.");
      expect(claudeMigration).toContain("Keep SDD orchestration.");
      expect(claudeMigration).toContain("<!-- gentle-ai:persona -->\nSenior Architect, 15+ years experience, GDE & MVP.  \n<!-- /gentle-ai:persona -->");
      expect(claudeMigration).toContain("Gentle AI persona retained");
      expect(claudeMigration).toContain("\uFEFF\n");
      expect(claudeMigration).not.toContain("Old Jarvis overlay.");
      expect(claudeMigration).toContain("## Personality");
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
        "artifacts/context/persona/karpathy-guidelines.md",
        "artifacts/context/persona/learning-coach.md",
        "artifacts/rules/safety.md",
        "artifacts/capabilities/engram.md",
      ]);
      expect(manifest.targets && Object.keys(manifest.targets)).toEqual(["claude", "codex"]);

      const graph = await buildResourceGraph(manifest, { baseDir: outDir });
      expect(graph.nodes.map((node) => node.artifact.name)).toEqual([
        "jarvis", "karpathy-guidelines", "learning-coach", "safety", "engram",
      ]);
      expect(graph.nodes.filter((node) => node.artifact.tags?.includes("persona")))
        .toEqual([expect.objectContaining({ id: "jarvis", artifact: expect.objectContaining({
          tags: ["persona", "jarvis", "default"],
        }) })]);
      expect(await readFile(join(outDir, "previews", "codex.md"), "utf8"))
        .toContain("gentlesmith-preview target=codex");
      const review = JSON.parse(await readFile(join(outDir, "draft-review.json"), "utf8"));
      expect(review.draftSource).toBe("legacy-fallback");
      expect(review.desiredPersonaProof).toEqual({
        schemaVersion: 1,
        authority: "legacy-source-ref",
        sourceRef: "persona/jarvis",
        artifactRef: "artifacts/context/persona/jarvis.md",
        sourceBodySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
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
      await Bun.write(join(assessmentDir, "assessment.json"), JSON.stringify({
        profileSynthesis: { schemaVersion: 1 }, profileSynthesisDigest: "invalid",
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
      expect(result.draftSource).toBe("legacy-fallback");
      await expect(readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("skips the migration preview when two live files map to one target", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-draft-ambiguous-"));
    const runtimeHome = join(root, "runtime");
    const packageRoot = join(root, "package");
    const assessmentDir = join(root, "assessment");
    const outDir = join(root, "draft");

    try {
      await mkdir(join(runtimeHome, "profiles"), { recursive: true });
      await mkdir(join(packageRoot, "fragments", "rules"), { recursive: true });
      await mkdir(join(root, ".claude"), { recursive: true });
      await mkdir(assessmentDir, { recursive: true });
      await Bun.write(join(runtimeHome, "profiles", "base.yaml"), "name: base\ninclude:\n  - rules/safety\n");
      await Bun.write(join(packageRoot, "fragments", "rules", "safety.md"), "# Safety\n\nVerify first.\n");
      const persona = "<!-- gentle-ai:persona -->\nSenior Architect, 15+ years experience, GDE & MVP.\n<!-- /gentle-ai:persona -->\n";
      const ownership = (name: string, identity: string) => ({
        path: join(root, ".claude", name), evidenceClass: "live-instruction", size: 10, sha256: name,
        fileIdentity: identity, markers: [], fingerprints: ["gentleman-senior-architect"],
        personaOwners: ["gentle-ai-gentleman"], hasPersonaConflict: false,
      });
      for (const name of ["CLAUDE.md", "AGENTS.md"]) await Bun.write(join(root, ".claude", name), persona);
      await Bun.write(join(assessmentDir, "assessment-context.json"), JSON.stringify({
        scan: {
          cwd: root, homeDir: root, candidates: [],
          capabilities: [{ id: "engram", kind: "mcp", target: "claude", sourcePath: "a", status: "detected" }],
          warnings: [], nextAction: { kind: "browse-manual", command: "gentlesmith browse", note: "Choose manually." },
        },
        environmentEvidence: {
          schemaVersion: 2,
          instructionOwnership: [ownership("CLAUDE.md", "1:1"), ownership("AGENTS.md", "1:2")],
          gentlesmith: { profiles: [], targets: [], renderedOutputs: [] },
          gentleAi: { installedAgents: [] },
          warnings: [],
        },
      }));

      const result = await createProfileDraftFromAssessment({
        assessmentDir, profileName: "base", draftName: "jarvis", outDir, runtimeHome, packageRoot,
      });

      expect(result.wroteFiles).toBe(true);
      expect(result.migrationPreviews).toEqual([]);
      expect(result.migrationReadiness).toContainEqual({
        target: "claude",
        status: "review",
        reason: "Multiple live instruction files map to this target; no migration preview was generated.",
      });
      expect(existsSync(join(outDir, "migration-previews"))).toBe(false);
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
      expect(result.stdout.toString()).toContain("Draft source: legacy-fallback");
      expect(result.stdout.toString()).toContain("No live agent files were changed");
      expect(await readFile(join(outDir, "previews", "codex.md"), "utf8"))
        .toContain("## Rule: Safety");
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

async function bundleBytes(root: string, directory = root): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(files, await bundleBytes(root, path));
    else files[path.slice(root.length + 1)] = await readFile(path, "utf8");
  }
  return Object.fromEntries(Object.entries(files).sort(([left], [right]) => left.localeCompare(right)));
}

async function fixtureVariant(root: string, name: string, mutate: (value: any) => void): Promise<string> {
  const directory = join(root, name);
  await cp(frontierFixture, directory, { recursive: true });
  const assessmentPath = join(directory, "assessment.json");
  const contextPath = join(directory, "assessment-context.json");
  const value = { assessment: JSON.parse(await readFile(assessmentPath, "utf8")), context: JSON.parse(await readFile(contextPath, "utf8")) };
  mutate(value);
  await Promise.all([Bun.write(assessmentPath, JSON.stringify(value.assessment)), Bun.write(contextPath, JSON.stringify(value.context))]);
  return directory;
}

function reverseObjectKeys(value: Record<string, unknown>): void {
  for (const key of Object.keys(value).reverse()) { const item = value[key]; delete value[key]; value[key] = item; }
}

describe("unmarked persona decomposition", () => {
  const persona = "Senior Architect, 15+ years experience, GDE & MVP.";

  test("removes an unmarked persona section and keeps the rest", () => {
    expect(decomposeUnmarkedGentlemanPersona(`## Rules\n\nKeep.\n\n## Personality\n\n${persona}\n\n## Tail\n\nKeep too.\n`))
      .toBe("## Rules\n\nKeep.\n\n## Tail\n\nKeep too.\n");
  });

  test("refuses when the persona section holds only the closing marker of a gentle-ai region", () => {
    const source = [
      "## Rules", "", "<!-- gentle-ai:engram-protocol -->", "Memory.", "",
      "## Personality", "", persona, "<!-- /gentle-ai:engram-protocol -->", "",
      "## Tail", "", "Keep.", "",
    ].join("\n");
    expect(decomposeUnmarkedGentlemanPersona(source)).toBeUndefined();
  });
});
