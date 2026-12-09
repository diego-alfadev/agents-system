import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseArtifactMarkdown,
  type ArtifactFrontmatter,
} from "../src/domain/artifact";
import { loadProfileManifest, parseProfileManifest } from "../src/domain/profile";
import { buildResourceGraph } from "../src/domain/resource-graph";
import { buildCapabilityMatrix } from "../src/domain/capability-matrix";
import { checkPublicExportPortability } from "../src/domain/validation";
import { isGeneratedAgentOutput } from "../src/domain/generated-output";
import { inspectManagedRegions, projectImportableMarkdown } from "../src/domain/managed-regions";
import { renderManagedMarkdown } from "../src/adapters/markdown-managed-block";
import { catalogAgentsMarkdown } from "../src/importers/agents-cataloger";
import { readTextFixture } from "../src/testing/golden";
import { runProfileV1Command } from "../bin/profile-v1";
import { compareProfileManifests } from "../src/application/profile-comparison";
import { runForge } from "../bin/forge";
import { runImport } from "../bin/import";
import { modularizeAgentsProfile } from "../src/application/modularize-agents";
import { assertImportableSource } from "../src/application/import-source";
import { buildCleanupPlan, buildScanBrief } from "../src/application/coach-cleanup";
import { scanAgentSetup } from "../src/application/scan-setup";
import { renderScanResult } from "../bin/scan";
import { renderCleanupPlan, renderCleanupResult, runCoach } from "../bin/coach";

const fixtures = join(import.meta.dir, "fixtures", "profile-v1");
// docs/benchmarks/ holds the owner's private Jarvis bundles and snapshots; it is never committed,
// so tests that read it run only on a machine that has a local copy.
const hasPrivateBenchmarks = ["jarvis-reference-bundle", "jarvis-recovered-bundle-2026-07-07"]
  .every((bundle) => existsSync(join(import.meta.dir, "..", "docs", "benchmarks", bundle)));

describe("profile v1 manifest and artifacts", () => {
  test("detects generated agent outputs through shared markers", () => {
    expect(isGeneratedAgentOutput("<!-- gentle-ai-overlay:gentlesmith -->")).toBe(true);
    expect(isGeneratedAgentOutput("<!-- agents-system:start -->\nLegacy.\n<!-- agents-system:end -->")).toBe(true);
    expect(isGeneratedAgentOutput("<!-- fragment: rules/safety.md (repo) -->")).toBe(true);
    expect(isGeneratedAgentOutput("agent.gentlesmith-jarvis")).toBe(true);
    expect(isGeneratedAgentOutput("## Rules\n\nHuman-authored source instructions.")).toBe(false);
  });

  test("prose that mentions a generated-output marker is not generated output", async () => {
    expect(isGeneratedAgentOutput("gentlesmith may create/update only `agent.gentlesmith-*`.")).toBe(false);
    expect(isGeneratedAgentOutput("Generated files start with `<!-- fragment: <ref> -->` lines.")).toBe(false);
    expect(isGeneratedAgentOutput("Never edit inside gentle-ai-overlay:gentlesmith regions by hand.")).toBe(false);
    expect(isGeneratedAgentOutput(await readFile(join(fixtures, "agents-md", "AGENTS.md"), "utf8"))).toBe(false);
    expect(isGeneratedAgentOutput("# Title\n\n  <!-- fragment: rules/safety.md (repo) -->\nBody.")).toBe(true);
  });

  test("real markers count as generated output when inline or reformatted", () => {
    expect(isGeneratedAgentOutput("# Title\nIntro <!-- fragment: rules/safety.md (repo) --> body.")).toBe(true);
    expect(isGeneratedAgentOutput("<!--fragment:rules/safety.md-->")).toBe(true);
    expect(isGeneratedAgentOutput("<!--gentle-ai-overlay:gentlesmith-->\nBody\n<!--/gentle-ai-overlay:gentlesmith-->")).toBe(true);
    expect(isGeneratedAgentOutput("Body <!--   /  gentle-ai-overlay:gentlesmith \t -->")).toBe(true);
    expect(isGeneratedAgentOutput("Text\t<!--\tgentle-ai-overlay:gentlesmith\t--> trailing")).toBe(true);
  });

  test("markers quoted as code are documentation, not generated output", () => {
    expect(isGeneratedAgentOutput("Wrap output in `<!-- gentle-ai-overlay:gentlesmith -->` markers.")).toBe(false);
    expect(isGeneratedAgentOutput("Example:\n\n```md\n<!-- fragment: rules/safety.md (repo) -->\n```\n")).toBe(false);
    expect(isGeneratedAgentOutput("~~~\n<!-- gentle-ai-overlay:gentlesmith -->\n~~~")).toBe(false);
    expect(isGeneratedAgentOutput("```\nunclosed fence\n<!-- fragment: rules/safety.md (repo) -->\n")).toBe(true);
    expect(isGeneratedAgentOutput("Use ``<!-- gentle-ai-overlay:gentlesmith --> ` marker`` in docs.")).toBe(false);
    expect(isGeneratedAgentOutput("Quote `\nthe <!-- fragment: rules/safety.md (repo) --> line` across lines.")).toBe(false);
    expect(isGeneratedAgentOutput("A stray ` tick.\n\n<!-- fragment: rules/safety.md (repo) -->\n")).toBe(true);
    expect(isGeneratedAgentOutput("An escaped \\` tick.\n<!-- fragment: rules/safety.md (repo) -->\nThen one ` tick.")).toBe(true);
    expect(isGeneratedAgentOutput("An escaped \\\\`backslash <!-- fragment: rules/safety.md (repo) --> quote` here.")).toBe(false);
  });

  test("a backtick-quoted payload inside a real marker comment is still a marker", () => {
    expect(isGeneratedAgentOutput("<!-- fragment: `safety.md` -->\nBody.")).toBe(true);
  });

  test("loads a neutral manifest without rendering target output", async () => {
    const profile = await loadProfileManifest(join(fixtures, "basic", "gentlesmith.profile.yaml"));

    expect(profile.schemaVersion).toBe(1);
    expect(profile.name).toBe("jarvis-portable");
    expect(profile.artifacts).toHaveLength(4);
    expect(profile.capabilities?.map((capability) => capability.id)).toEqual(["context7", "coolify-api"]);
    expect(profile.capabilities?.[0]).toMatchObject({
      provider: "context7",
      ownership: "external",
      portability: "reinstallable",
    });
    expect(profile.capabilities?.[1].env?.[0]).toMatchObject({ name: "COOLIFY_TOKEN", secret: true, required: true });
    expect(profile.capabilities?.[1].localPaths?.[0]).toMatchObject({ path: "~/.config/coolify/config.json", required: false });
    expect(profile.skills).toEqual([{
      id: "coolify-manager",
      description: "External Coolify operations skill.",
      provider: "skills.sh",
      ownership: "external",
      portability: "reinstallable",
      privacy: "public",
      targets: ["codex", "claude"],
    }]);
    expect(profile.artifacts[0]).toEqual({
      ref: "artifacts/rules/safety.md",
      exposure: "embed",
      overrides: {
        "markdown-managed-block": {
          title: "Operating Safety",
        },
      },
    });
  });

  test("rejects invalid capability ownership and portability metadata", () => {
    expect(() => parseProfileManifest([
      "schemaVersion: 1",
      "name: invalid-capability-snapshot",
      "artifacts: []",
      "capabilities:",
      "  - id: context7",
      "    type: mcp",
      "    description: Current docs MCP.",
      "    ownership: unknown-owner",
      "    portability: magical",
      "",
    ].join("\n"))).toThrow("ownership must be one of: external, gentlesmith, adopted");

    expect(() => parseProfileManifest([
      "schemaVersion: 1",
      "name: invalid-capability-portability",
      "artifacts: []",
      "capabilities:",
      "  - id: context7",
      "    type: mcp",
      "    description: Current docs MCP.",
      "    ownership: external",
      "    portability: magical",
      "",
    ].join("\n"))).toThrow("portability must be one of: portable, reinstallable, snapshot, local-only");
  });

  test("parses minimal neutral frontmatter and preserves body content", async () => {
    const raw = await readTextFixture(join(fixtures, "basic", "artifacts", "rules", "safety.md"));
    const artifact = parseArtifactMarkdown(raw, "artifacts/rules/safety.md");

    expect(artifact.frontmatter).toEqual({
      name: "safety",
      type: "rule",
      description: "Safety and reversible-action rules.",
      tags: ["safety", "workflow"],
      privacy: "public",
    } satisfies ArtifactFrontmatter);
    expect(artifact.body).toContain("Ask before destructive actions.");
  });

  test("rejects workflow artifacts that are not procedural Markdown", async () => {
    const raw = await readTextFixture(join(fixtures, "non-procedural-workflow.md"));

    expect(() => parseArtifactMarkdown(raw, "non-procedural-workflow.md"))
      .toThrow("Workflow artifact non-procedural-workflow.md must contain procedural Markdown");
  });

  test("warns when target-specific fields are placed in core artifact frontmatter", async () => {
    const raw = await readTextFixture(join(fixtures, "target-specific-field.md"));
    const artifact = parseArtifactMarkdown(raw, "target-specific-field.md");

    expect(artifact.warnings).toContain(
      'target-specific field "allowed-tools" should live in adapter overrides',
    );
  });
  test("assimilates AGENTS.md into a reviewable profile bundle", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-assimilate-"));
    try {
      const output = await runProfileV1Command([
        "assimilate",
        "--source",
        join(fixtures, "agents-md", "AGENTS.md"),
        "--out",
        outDir,
        "--name",
        "assimilated-agents",
        "--json",
      ]);
      const parsed = JSON.parse(output);

      expect(parsed.profile).toBe("assimilated-agents");
      expect(parsed.artifacts.map((artifact: { ref: string }) => artifact.ref)).toEqual([
        "artifacts/context/product-direction.md",
        "artifacts/context/architecture.md",
        "artifacts/rules/opencode.md",
        "artifacts/rules/skills.md",
        "artifacts/workflows/verification.md",
      ]);

      const manifest = await readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8");
      expect(manifest).toContain("name: assimilated-agents");
      expect(manifest).not.toContain("adapter: markdown-managed-block");

      const workflow = await readFile(join(outDir, "artifacts", "workflows", "verification.md"), "utf8");
      expect(workflow).toContain("type: workflow");
      expect(workflow).toContain("privacy: private");
      expect(workflow).toContain("bun run typecheck");

      const inspected = await runProfileV1Command([
        "inspect",
        "--profile",
        join(outDir, "gentlesmith.profile.yaml"),
      ]);
      expect(inspected).toContain("Profile: assimilated-agents");
      expect(inspected).toContain("Targets: (none)");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("previews AGENTS.md assimilation without writing files", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-assimilate-dry-"));
    try {
      const output = await runProfileV1Command([
        "assimilate",
        "--source",
        join(fixtures, "agents-md", "AGENTS.md"),
        "--out",
        outDir,
        "--dry-run",
      ]);

      expect(output).toContain("Profile assimilation preview.");
      await expect(readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).rejects.toThrow();
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });



  test("fails assimilation when AGENTS.md has no catalogable sections", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-assimilate-empty-"));
    const sourcePath = join(outDir, "AGENTS.md");
    try {
      await Bun.write(sourcePath, "# AGENTS.md\n\n");

      await expect(runProfileV1Command([
        "assimilate",
        "--source",
        sourcePath,
        "--out",
        join(outDir, "out"),
      ])).rejects.toThrow("No AGENTS.md sections found to assimilate");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("refuses to write through symlinked output directories", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-assimilate-dir-symlink-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "gentlesmith-assimilate-dir-outside-"));
    const sourcePath = join(outDir, "AGENTS.md");
    try {
      await Bun.write(sourcePath, "# AGENTS.md\n\n## Context\n\nDo not write through symlinked directories.\n");
      await mkdir(join(outDir, "draft"), { recursive: true });
      await symlink(outsideDir, join(outDir, "draft", "artifacts"));

      await expect(runProfileV1Command([
        "assimilate",
        "--source",
        sourcePath,
        "--out",
        join(outDir, "draft"),
      ])).rejects.toThrow("Refusing to write through symlinked profile bundle directory");
      await expect(readFile(join(outsideDir, "context", "context.md"), "utf8")).rejects.toThrow();
    } finally {
      await rm(outDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  test("refuses to write through dangling symlinks in the output tree", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-assimilate-symlink-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "gentlesmith-assimilate-outside-"));
    const sourcePath = join(outDir, "AGENTS.md");
    const outsideTarget = join(outsideDir, "created.md");
    try {
      await Bun.write(sourcePath, "# AGENTS.md\n\n## Context\n\nDo not write through symlinks.\n");
      await mkdir(join(outDir, "draft", "artifacts", "context"), { recursive: true });
      await symlink(outsideTarget, join(outDir, "draft", "artifacts", "context", "context.md"));

      await expect(runProfileV1Command([
        "assimilate",
        "--source",
        sourcePath,
        "--out",
        join(outDir, "draft"),
      ])).rejects.toThrow("Refusing to overwrite existing profile files");
      await expect(readFile(outsideTarget, "utf8")).rejects.toThrow();
    } finally {
      await rm(outDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  test("refuses to overwrite an existing assimilated profile", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-assimilate-conflict-"));
    try {
      await runProfileV1Command([
        "assimilate",
        "--source",
        join(fixtures, "agents-md", "AGENTS.md"),
        "--out",
        outDir,
      ]);

      await expect(runProfileV1Command([
        "assimilate",
        "--source",
        join(fixtures, "agents-md", "AGENTS.md"),
        "--out",
        outDir,
      ])).rejects.toThrow("Refusing to overwrite existing profile files");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

});

describe("resource graph and rendering", () => {
  test("derives graph nodes and dependency edges from manifest and artifacts", async () => {
    const profilePath = join(fixtures, "basic", "gentlesmith.profile.yaml");
    const profile = await loadProfileManifest(profilePath);
    const graph = await buildResourceGraph(profile, { baseDir: join(fixtures, "basic") });

    expect(graph.nodes.map((node) => node.id)).toEqual([
      "safety",
      "coolify-deploy",
      "coolify-manager",
      "context7",
    ]);
    expect(graph.edges).toContainEqual({
      from: "coolify-deploy",
      to: "coolify-manager",
      reason: "requires",
      targetType: "skill",
    });
    expect(graph.edges).toContainEqual({
      from: "coolify-deploy",
      to: "coolify-api",
      reason: "requires",
      targetType: "capability",
    });
    expect(graph.capabilities.map((capability) => capability.id)).toEqual(["context7", "coolify-api"]);
    expect(graph.skills).toEqual([expect.objectContaining({
      id: "coolify-manager",
      provider: "skills.sh",
      ownership: "external",
    })]);
    expect(graph.edges).toContainEqual({
      from: "jarvis-portable",
      to: "coolify-manager",
      reason: "reference",
      targetType: "skill",
    });
    expect(graph.warnings).toEqual([]);
    expect(graph.nodes.find((node) => node.id === "safety")?.overrides).toEqual({
      "markdown-managed-block": {
        title: "Operating Safety",
      },
    });
  });

  test("renders embed, mention, and none exposure through markdown adapter", async () => {
    const profile = await loadProfileManifest(join(fixtures, "basic", "gentlesmith.profile.yaml"));
    const graph = await buildResourceGraph(profile, { baseDir: join(fixtures, "basic") });
    const rendered = renderManagedMarkdown({ graph, targetName: "codex" });
    const expected = await readTextFixture(join(fixtures, "basic", "expected", "codex.md"));

    expect(rendered.content).toBe(expected);
    expect(rendered.content).toContain("## Rule: Operating Safety\n\n# Safety");
    expect(rendered.content).toContain("## Workflow: Coolify Deploy\n\n# Coolify Deploy Workflow");
    expect(rendered.content).toContain("## Skill Reference: Coolify Manager");
    expect(rendered.content).toContain(
      "Use/load external skill `coolify-manager`: External skill for Coolify troubleshooting and deployments.",
    );
    expect(rendered.content).not.toContain("# Gentlesmith Profile");
    expect(rendered.content).not.toContain("Portable Jarvis profile for coding agents.");
    expect(rendered.content).not.toContain("Safety and reversible-action rules.");
    expect(rendered.content).not.toContain("Deploy and verify Coolify apps safely.");
    expect(rendered.content).not.toContain("Requires skills:");
    expect(rendered.content).not.toContain("Requires capabilities:");
    expect(rendered.content).not.toContain("Context7 capability");
    expect(rendered.content.indexOf("## Rule: Operating Safety"))
      .toBeLessThan(rendered.content.indexOf("## Workflow: Coolify Deploy"));
    expect(rendered.content.indexOf("## Workflow: Coolify Deploy"))
      .toBeLessThan(rendered.content.indexOf("## Skill Reference: Coolify Manager"));
    expect(rendered.content.endsWith("\n")).toBe(true);
    expect(rendered.content.endsWith("\n\n")).toBe(false);
    expect(rendered.warnings).toEqual([]);
  });

  test("keeps titles stable and projects metadata out of managed Markdown", async () => {
    const profile = await loadProfileManifest(join(fixtures, "basic", "gentlesmith.profile.yaml"));
    const graph = await buildResourceGraph(profile, { baseDir: join(fixtures, "basic") });
    const workflow = graph.nodes.find((node) => node.id === "coolify-deploy");
    expect(workflow).toBeDefined();

    const rendered = renderManagedMarkdown({
      targetName: "codex",
      graph: {
        ...graph,
        profile: {
          ...graph.profile,
          name: "owner-private-profile",
          description: "AUDIT_RECOVERY_PROFILE_METADATA",
        },
        warnings: ["AUDIT_RECOVERY_WARNING"],
        nodes: [{
          ...workflow!,
          id: "mixed_case-ID",
          artifact: {
            ...workflow!.artifact,
            name: "mixed_case-ID",
            description: "AUDIT_RECOVERY_ARTIFACT_METADATA",
            requires: {
              skills: ["PRIVATE_SKILL_REQUIREMENT"],
              capabilities: ["PRIVATE_CAPABILITY_REQUIREMENT"],
              artifacts: ["PRIVATE_ARTIFACT_REQUIREMENT"],
            },
          },
          body: "# Unstable Body Heading\n\nOperational body.",
        }],
      },
    });

    expect(rendered.content).toBe("## Workflow: Mixed Case ID\n\n# Unstable Body Heading\n\nOperational body.\n");
    expect(rendered.content).not.toContain("owner-private-profile");
    expect(rendered.content).not.toContain("AUDIT_RECOVERY");
    expect(rendered.content).not.toContain("PRIVATE_");
    expect(rendered.warnings).toEqual(["AUDIT_RECOVERY_WARNING"]);
  });

  test("rejects Windows absolute artifact refs as non-portable", async () => {
    const profileRoot = await mkdtemp(join(tmpdir(), "gentlesmith-windows-path-profile-"));
    try {
      await Bun.write(join(profileRoot, "gentlesmith.profile.yaml"), [
        "schemaVersion: 1",
        "name: windows-path-profile",
        "artifacts:",
        "  - ref: C:\\Users\\diego\\secret.md",
        "",
      ].join("\n"));

      await expect(loadProfileManifest(join(profileRoot, "gentlesmith.profile.yaml")))
        .rejects.toThrow("must be a relative path inside the profile directory");
    } finally {
      await rm(profileRoot, { recursive: true, force: true });
    }
  });

  test("rejects artifact refs that escape the profile directory", async () => {
    const profileRoot = await mkdtemp(join(tmpdir(), "gentlesmith-escape-profile-"));
    try {
      await Bun.write(join(profileRoot, "gentlesmith.profile.yaml"), [
        "schemaVersion: 1",
        "name: escaping-profile",
        "artifacts:",
        "  - ref: ../secret.md",
        "",
      ].join("\n"));

      await expect(loadProfileManifest(join(profileRoot, "gentlesmith.profile.yaml")))
        .rejects.toThrow("must be a relative path inside the profile directory");
    } finally {
      await rm(profileRoot, { recursive: true, force: true });
    }
  });

  test("fails deterministically when a profile references a missing artifact", async () => {
    const profile = await loadProfileManifest(join(fixtures, "missing-ref", "gentlesmith.profile.yaml"));

    await expect(buildResourceGraph(profile, { baseDir: join(fixtures, "missing-ref") }))
      .rejects.toThrow("Artifact not found: artifacts/rules/missing.md");
  });

  test("fails deterministically when two artifacts share the same identity", async () => {
    const profile = await loadProfileManifest(join(fixtures, "duplicate", "gentlesmith.profile.yaml"));

    await expect(buildResourceGraph(profile, { baseDir: join(fixtures, "duplicate") }))
      .rejects.toThrow("Duplicate resource identity: safety");
  });

  test("fails deterministically when requires.artifacts points to an unknown artifact", async () => {
    const profile = await loadProfileManifest(join(fixtures, "dangling-requires", "gentlesmith.profile.yaml"));

    await expect(buildResourceGraph(profile, { baseDir: join(fixtures, "dangling-requires") }))
      .rejects.toThrow("Artifact dependency not found: missing-workflow required by safety");
  });

  test("blocks public exports that include private or local artifacts", async () => {
    const profile = await loadProfileManifest(join(fixtures, "private", "gentlesmith.profile.yaml"));
    const graph = await buildResourceGraph(profile, { baseDir: join(fixtures, "private") });
    const report = checkPublicExportPortability(graph);

    expect(report.exportable).toBe(false);
    expect(report.issues).toEqual([
      {
        kind: "artifact",
        artifact: "local-toolchain",
        privacy: "local",
        path: "artifacts/context/local-toolchain.md",
      },
    ]);
  });

  test("warns when artifacts require undeclared capabilities", async () => {
    const raw = await readTextFixture(join(fixtures, "basic", "artifacts", "workflows", "coolify-deploy.md"));
    const graph = await buildResourceGraph({
      schemaVersion: 1,
      name: "missing-capability",
      artifacts: [{ ref: "artifacts/workflows/coolify-deploy.md" }],
      capabilities: [],
    }, { baseDir: join(fixtures, "basic") });

    expect(raw).toContain("coolify-api");
    expect(graph.warnings).toContain("Capability dependency not declared: coolify-api required by coolify-deploy");
  });

  test("warns when artifacts require undeclared skills", async () => {
    const graph = await buildResourceGraph({
      schemaVersion: 1,
      name: "missing-skill",
      artifacts: [{ ref: "artifacts/workflows/coolify-deploy.md" }],
      capabilities: [{
        id: "coolify-api",
        type: "tool",
        description: "Coolify API.",
      }],
      skills: [],
    }, { baseDir: join(fixtures, "basic") });

    expect(graph.warnings).toContain("Skill dependency not declared: coolify-manager required by coolify-deploy");
  });

  test("blocks public exports that include private external skills", async () => {
    const profile = await loadProfileManifest(join(fixtures, "basic", "gentlesmith.profile.yaml"));
    const graph = await buildResourceGraph({
      ...profile,
      skills: [{
        id: "private-skill",
        privacy: "private",
        ownership: "external",
      }],
    }, { baseDir: join(fixtures, "basic") });

    expect(checkPublicExportPortability(graph).issues).toContainEqual({
      kind: "skill",
      artifact: "private-skill",
      privacy: "private",
      path: "skills.private-skill",
    });
  });


  test("keeps target-scoped capabilities as matrix data instead of graph warnings", async () => {
    const profile = await loadProfileManifest(join(fixtures, "basic", "gentlesmith.profile.yaml"));
    const graph = await buildResourceGraph({
      ...profile,
      targets: {
        codex: { adapter: "markdown-managed-block" },
        opencode: { adapter: "markdown-managed-block" },
      },
    }, { baseDir: join(fixtures, "basic") });

    expect(graph.warnings).not.toContain("Capability context7 is not declared for target opencode");

    const matrix = buildCapabilityMatrix({
      ...profile,
      targets: {
        codex: { adapter: "markdown-managed-block" },
        opencode: { adapter: "markdown-managed-block" },
      },
    });

    expect(matrix).toContainEqual({
      target: "opencode",
      capability: "context7",
      type: "mcp",
      level: "not-declared",
      reason: "Capability does not declare this target in profile.targets applicability.",
    });
  });



  test("warns when public capabilities declare local-only paths", async () => {
    const profile = await loadProfileManifest(join(fixtures, "basic", "gentlesmith.profile.yaml"));
    const graph = await buildResourceGraph({
      ...profile,
      capabilities: [{
        id: "public-local-tool",
        type: "tool",
        description: "Public tool with local path.",
        privacy: "public",
        localPaths: [{ path: "~/.config/tool/config.json" }],
      }],
    }, { baseDir: join(fixtures, "basic") });

    expect(graph.warnings).toContain("Capability public-local-tool declares localPaths but is marked public");
  });

  test("builds a conservative capability target matrix", async () => {
    const profile = await loadProfileManifest(join(fixtures, "basic", "gentlesmith.profile.yaml"));
    const matrix = buildCapabilityMatrix({
      ...profile,
      targets: {
        codex: { adapter: "markdown-managed-block" },
        opencode: { adapter: "markdown-managed-block" },
        unknown: { adapter: "markdown-managed-block" },
      },
    });

    expect(matrix).toContainEqual(expect.objectContaining({
      target: "codex",
      capability: "context7",
      type: "mcp",
      level: "detect-only",
    }));
    expect(matrix).toContainEqual(expect.objectContaining({
      target: "opencode",
      capability: "context7",
      type: "mcp",
      level: "not-declared",
    }));
    expect(matrix).toContainEqual(expect.objectContaining({
      target: "unknown",
      capability: "coolify-api",
      type: "tool",
      level: "unsupported",
    }));
  });

  const jarvisBenchmarkBundles = [
    {
      label: "reference",
      directory: "jarvis-reference-bundle",
      profileName: "jarvis-reference",
    },
    {
      label: "recovered",
      directory: "jarvis-recovered-bundle-2026-07-07",
      profileName: "jarvis-recovered",
    },
  ] as const;

  for (const benchmark of jarvisBenchmarkBundles) {
    test.skipIf(!hasPrivateBenchmarks)(`renders the ${benchmark.label} Jarvis bundle as a portable operational prompt`, async () => {
      const bundleDir = join(import.meta.dir, "..", "docs", "benchmarks", benchmark.directory);
      const profilePath = join(bundleDir, "gentlesmith.profile.yaml");
      const profile = await loadProfileManifest(profilePath);
      const graph = await buildResourceGraph(profile, { baseDir: bundleDir });
      const rendered = renderManagedMarkdown({ graph, targetName: "codex" });
      const derivation = graph.nodes.find((node) => node.id === "profile-derivation-routine");

      expect(profile.name).toBe(benchmark.profileName);
      expect(profile.description).toBe("Portable operating-partner benchmark profile.");
      expect(derivation?.exposure).toBe("none");
      expect(graph.edges).toContainEqual({
        from: "profile-derivation-routine",
        to: "jarvis-core",
        reason: "requires",
        targetType: "artifact",
      });
      expect(graph.edges).toContainEqual({
        from: "profile-derivation-routine",
        to: "collaboration-rules",
        reason: "requires",
        targetType: "artifact",
      });
      expect(graph.edges).toContainEqual({
        from: "profile-derivation-routine",
        to: "harness-safety",
        reason: "requires",
        targetType: "artifact",
      });
      expect(graph.warnings).toEqual([]);

      expect(rendered.content).toContain("## Context: Jarvis Core");
      expect(rendered.content).toContain("## Context: Learning Partner");
      expect(rendered.content).toContain("## Rule: Collaboration Rules");
      expect(rendered.content).toContain("## Rule: Harness Safety");
      expect(rendered.content).toContain("## Workflow: Focus And Scope Routine");
      expect(rendered.content).toContain("Progressively disclose detail");
      expect(rendered.content).toContain("Batch independent high-value questions");
      expect(rendered.content).toContain("option menu");
      expect(rendered.content).toContain("branching or dependent questions");
      expect(rendered.content).toContain("risky action");
      expect(rendered.content).toContain("wait before continuing that branch");

      for (const prohibited of [
        "Owner",
        "Recovered source evidence",
        "~/.gentlesmith",
        "fragments/",
        "May 28",
        "2026-",
        "Requires skills:",
        "Requires capabilities:",
        "Requires artifacts:",
        "profile-derivation-routine",
        "deriving specialist profiles",
        "jarvis-finance",
      ]) {
        expect(rendered.content).not.toContain(prohibited);
      }

      const report = await compareProfileManifests({
        referencePath: join(
          import.meta.dir,
          "..",
          "docs",
          "benchmarks",
          "jarvis-reference-bundle",
          "gentlesmith.profile.yaml",
        ),
        candidatePath: profilePath,
      });
      expect(report.status).toBe(benchmark.label === "reference" ? "aligned" : "candidate-has-gaps");
      expect(report.summary).toEqual({
        referenceResources: 18,
        candidateResources: 18,
        matched: 18,
        missing: 0,
        extra: 0,
        changed: benchmark.label === "reference" ? 0 : 5,
      });
    });

    test.skipIf(!hasPrivateBenchmarks)(`preserves graph validation semantics for the ${benchmark.label} Jarvis bundle`, async () => {
      const bundleDir = join(import.meta.dir, "..", "docs", "benchmarks", benchmark.directory);
      const profile = await loadProfileManifest(join(bundleDir, "gentlesmith.profile.yaml"));

      await expect(buildResourceGraph({
        ...profile,
        artifacts: profile.artifacts.filter((artifact) => artifact.ref !== "artifacts/context/jarvis-core.md"),
      }, { baseDir: bundleDir })).rejects.toThrow(
        "Artifact dependency not found: jarvis-core required by learning-partner",
      );

      const validationDir = await mkdtemp(join(tmpdir(), `gentlesmith-${benchmark.label}-validation-`));
      try {
        await cp(bundleDir, validationDir, { recursive: true });
        const corePath = join(validationDir, "artifacts", "context", "jarvis-core.md");
        const core = await readFile(corePath, "utf8");
        await Bun.write(corePath, core.replace(
          "privacy: private\n---",
          [
            "privacy: private",
            "requires:",
            "  skills: [undeclared-benchmark-skill]",
            "  capabilities: [undeclared-benchmark-capability]",
            "---",
          ].join("\n"),
        ));

        const warningGraph = await buildResourceGraph(profile, { baseDir: validationDir });
        expect(warningGraph.warnings).toContain(
          "Skill dependency not declared: undeclared-benchmark-skill required by jarvis-core",
        );
        expect(warningGraph.warnings).toContain(
          "Capability dependency not declared: undeclared-benchmark-capability required by jarvis-core",
        );
      } finally {
        await rm(validationDir, { recursive: true, force: true });
      }
    });
  }

  test.skipIf(!hasPrivateBenchmarks)("matches the recovered Codex AGENTS review snapshot exactly", async () => {
    const benchmarksDir = join(import.meta.dir, "..", "docs", "benchmarks");
    const rendered = await runProfileV1Command([
      "render",
      "--profile", join(
        benchmarksDir,
        "jarvis-recovered-bundle-2026-07-07",
        "gentlesmith.profile.yaml",
      ),
      "--target", "codex",
    ]);
    const snapshot = await readFile(
      join(benchmarksDir, "jarvis-recovered-codex-agents-2026-07-11.md"),
      "utf8",
    );

    expect(rendered).toBe(snapshot);
  });

  test.skipIf(!hasPrivateBenchmarks)("matches the canonical Jarvis reference Codex snapshot exactly", async () => {
    const benchmarksDir = join(import.meta.dir, "..", "docs", "benchmarks");
    const rendered = await runProfileV1Command([
      "render",
      "--profile", join(benchmarksDir, "jarvis-reference-bundle", "gentlesmith.profile.yaml"),
      "--target", "codex",
    ]);
    const snapshot = await readFile(
      join(benchmarksDir, "jarvis-reference-codex-agents-2026-07-18.md"),
      "utf8",
    );

    expect(rendered).toBe(snapshot);
    expect(rendered).toContain("knowledge and current abstraction level");
    expect(rendered).toContain("functional or coordination level");
    expect(rendered).toContain("Track where the explanation stopped");
    expect(rendered).toContain("attention or context is visibly slipping");
  });

  test.skipIf(!hasPrivateBenchmarks)("keeps the Jarvis reference benchmark bundle loadable", async () => {
    const bundleDir = join(import.meta.dir, "..", "docs", "benchmarks", "jarvis-reference-bundle");
    const profile = await loadProfileManifest(join(bundleDir, "gentlesmith.profile.yaml"));
    const graph = await buildResourceGraph(profile, { baseDir: bundleDir });

    expect(graph.profile.name).toBe("jarvis-reference");
    expect(graph.nodes.map((node) => node.id)).toContain("profile-derivation-routine");
    expect(graph.capabilities.map((capability) => capability.id)).toContain("gentle-ai-plumbing");
    expect(graph.skills).toEqual([]);
    expect(graph.warnings).toEqual([]);
  });

  test.skipIf(!hasPrivateBenchmarks)("compares candidate profiles against a reference bundle", async () => {
    const bundleDir = join(import.meta.dir, "..", "docs", "benchmarks", "jarvis-reference-bundle");
    const referencePath = join(bundleDir, "gentlesmith.profile.yaml");
    const profile = await loadProfileManifest(referencePath);
    const candidateDir = await mkdtemp(join(tmpdir(), "gentlesmith-compare-"));

    try {
      await modularizeAgentsProfile({
        sourcePath: join(fixtures, "agents-md", "AGENTS.md"),
        outDir: candidateDir,
        profileName: "candidate",
        targetName: "codex",
      });
      const report = await compareProfileManifests({
        referencePath,
        candidatePath: join(candidateDir, "gentlesmith.profile.yaml"),
      });

      expect(profile.name).toBe("jarvis-reference");
      expect(report.status).toBe("candidate-has-gaps");
      expect(report.missing).toContainEqual(expect.objectContaining({
        kind: "artifact",
        id: "jarvis-core",
      }));
      expect(report.extra).toContainEqual(expect.objectContaining({
        kind: "artifact",
        id: "product-direction",
      }));
    } finally {
      await rm(candidateDir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasPrivateBenchmarks)("exposes profile comparison through the Profile v1 CLI", async () => {
    const referencePath = join(import.meta.dir, "..", "docs", "benchmarks", "jarvis-reference-bundle", "gentlesmith.profile.yaml");

    const output = await runProfileV1Command([
      "compare",
      "--reference", referencePath,
      "--candidate", referencePath,
    ]);

    expect(output).toContain("Status: aligned");
    expect(output).toContain("Coverage: 18/18 reference resources");
    expect(output).toContain("Scope: profile-contract equivalence; model behavior is not guaranteed.");
  });

  test.skipIf(!hasPrivateBenchmarks)("reports frozen recovered Jarvis content drift from the final reference", async () => {
    const referencePath = join(import.meta.dir, "..", "docs", "benchmarks", "jarvis-reference-bundle", "gentlesmith.profile.yaml");
    const recoveredPath = join(import.meta.dir, "..", "docs", "benchmarks", "jarvis-recovered-bundle-2026-07-07", "gentlesmith.profile.yaml");

    const report = await compareProfileManifests({
      referencePath,
      candidatePath: recoveredPath,
    });

    expect(report.status).toBe("candidate-has-gaps");
    expect(report.summary).toMatchObject({
      referenceResources: 18,
      candidateResources: 18,
      matched: 18,
      missing: 0,
      extra: 0,
      changed: 5,
    });
    expect(report.changed).toContainEqual(expect.objectContaining({
      id: "learning-partner",
      changes: ["content: changed"],
    }));
    expect(report.changed).toContainEqual(expect.objectContaining({
      id: "harness-safety",
      changes: ["content: changed"],
    }));
    for (const id of ["engram", "gentle-ai-plumbing", "sdd-agent-teams"]) {
      expect(report.changed).toContainEqual(expect.objectContaining({
        id,
        changes: [expect.stringMatching(/^description: /)],
      }));
    }
  });

  test.skipIf(!hasPrivateBenchmarks)("compares artifact content, effective exposure, and canonical capability metadata", async () => {
    const referenceDir = join(import.meta.dir, "..", "docs", "benchmarks", "jarvis-reference-bundle");
    const candidateDir = await mkdtemp(join(tmpdir(), "gentlesmith-contract-compare-"));
    try {
      await cp(referenceDir, candidateDir, { recursive: true });
      const manifestPath = join(candidateDir, "gentlesmith.profile.yaml");
      const artifactPath = join(candidateDir, "artifacts", "context", "learning-partner.md");
      const mentionPath = join(candidateDir, "artifacts", "integrations", "gentle-ai-plumbing.md");
      const derivationPath = join(candidateDir, "artifacts", "workflows", "profile-derivation.md");
      const manifest = await readFile(manifestPath, "utf8");
      await Bun.write(manifestPath, manifest
        .replace("artifacts/context/learning-partner.md\n    exposure: embed", "artifacts/context/learning-partner.md\n    exposure: mention")
        .replace("provider: engram", "provider: engram-next")
        .replaceAll("targets: [claude, codex, gemini, opencode]", "targets: [opencode, gemini, codex, claude]"));
      const artifact = await readFile(artifactPath, "utf8");
      await Bun.write(artifactPath, artifact.replace("Teach while helping", "Guide while helping"));
      const mention = await readFile(mentionPath, "utf8");
      await Bun.write(mentionPath, mention.replace(
        "description: External platform plumbing managed by gentle-ai.",
        "description: Changed operational mention.",
      ));
      const derivation = await readFile(derivationPath, "utf8");
      await Bun.write(derivationPath, derivation.replace(
        "artifacts: [jarvis-core, collaboration-rules, harness-safety]",
        "artifacts: [harness-safety, jarvis-core, collaboration-rules]",
      ));

      const report = await compareProfileManifests({
        referencePath: join(referenceDir, "gentlesmith.profile.yaml"),
        candidatePath: manifestPath,
      });

      expect(report.changed).toContainEqual(expect.objectContaining({
        id: "learning-partner",
        changes: ["exposure: embed -> mention", "content: changed"],
      }));
      expect(report.changed).toContainEqual(expect.objectContaining({
        id: "engram",
        changes: ["provider: engram -> engram-next"],
      }));
      expect(report.changed).toContainEqual(expect.objectContaining({
        id: "gentle-ai-plumbing",
        changes: ["content: changed"],
      }));
      expect(report.changed).not.toContainEqual(expect.objectContaining({ id: "context7" }));
      expect(report.changed).not.toContainEqual(expect.objectContaining({ id: "profile-derivation-routine" }));
    } finally {
      await rm(candidateDir, { recursive: true, force: true });
    }
  });

  test("compares nested capability, skill, artifact, and target contracts", async () => {
    const referenceDir = join(fixtures, "basic");
    const candidateDir = await mkdtemp(join(tmpdir(), "gentlesmith-nested-contract-"));
    try {
      await cp(referenceDir, candidateDir, { recursive: true });
      const manifestPath = join(candidateDir, "gentlesmith.profile.yaml");
      const manifest = await readFile(manifestPath, "utf8");
      await Bun.write(manifestPath, manifest
        .replaceAll("targets: [codex, claude]", "targets: [claude, codex]")
        .replace("Coolify API token referenced", "Changed token contract referenced")
        .replace("Optional local Coolify CLI config.", "Changed local config contract.")
        .replace(
          "description: External Coolify operations skill.\n    provider: skills.sh\n    ownership: external",
          "description: Changed skill contract.\n    provider: skills.sh\n    ownership: adopted",
        )
        .replace("title: Operating Safety", "title: Changed Safety")
        .replace("adapter: markdown-managed-block", "adapter: alternate-adapter\n    mode: strict\n    overrides: { policy: guarded }"));
      const workflowPath = join(candidateDir, "artifacts", "workflows", "coolify-deploy.md");
      const workflow = await readFile(workflowPath, "utf8");
      await Bun.write(workflowPath, workflow.replace("- coolify-api", "- context7"));

      const report = await compareProfileManifests({
        referencePath: join(referenceDir, "gentlesmith.profile.yaml"),
        candidatePath: manifestPath,
      });
      const changes = new Map(report.changed.map((item) => [item.id, item.changes]));
      expect(changes.get("coolify-api")).toEqual(["operational metadata: changed"]);
      expect(changes.get("coolify-manager")).toEqual([
        "description: External Coolify operations skill. -> Changed skill contract.",
        "ownership: external -> adopted",
      ]);
      expect(changes.get("safety")).toEqual(["operational metadata: changed"]);
      expect(changes.get("coolify-deploy")).toEqual(["operational metadata: changed"]);
      expect(changes.get("codex")).toEqual([
        "type: markdown-managed-block -> alternate-adapter",
        "mode: (none) -> strict",
        "operational metadata: changed",
      ]);
      expect(changes.has("context7")).toBe(false);
    } finally {
      await rm(candidateDir, { recursive: true, force: true });
    }
  });

  test("rejects capability env values because secrets must be referenced, not stored", () => {
    expect(() => parseProfileManifest(`
schemaVersion: 1
name: unsafe
capabilities:
  - id: private-mcp
    type: mcp
    description: Unsafe MCP config.
    env:
      - name: API_KEY
        value: plaintext-secret
artifacts: []
`, "unsafe-profile.yaml")).toThrow("value is not allowed");
  });
});

describe("AGENTS.md cataloging", () => {
  test("catalogs an existing AGENTS.md into named portable artifacts without losing intent", async () => {
    const source = await readTextFixture(join(fixtures, "agents-md", "AGENTS.md"));
    const catalog = catalogAgentsMarkdown(source);

    expect(catalog.artifacts.map((artifact) => `${artifact.frontmatter.type}:${artifact.frontmatter.name}`)).toEqual([
      "context:product-direction",
      "context:architecture",
      "rule:opencode",
      "rule:skills",
      "workflow:verification",
    ]);
    expect(catalog.artifacts.find((artifact) => artifact.frontmatter.name === "verification")?.body)
      .toContain("bun run typecheck");
    expect(catalog.artifacts.find((artifact) => artifact.frontmatter.name === "product-direction")?.body)
      .toContain("forge-first customization layer");
    expect(catalog.artifacts.find((artifact) => artifact.frontmatter.name === "opencode")?.body)
      .toContain("agent.gentlesmith-*");
    expect(catalog.artifacts.find((artifact) => artifact.frontmatter.name === "skills")?.body)
      .toContain("does not build skills");
    expect(catalog.warnings).toEqual([]);
  });



  test("preserves top-level AGENTS.md preamble before first second-level section", () => {
    const catalog = catalogAgentsMarkdown("# AGENTS.md\n\nNever overwrite unknown work.\n\n## Rules\n\nAsk before destructive actions.\n");

    expect(catalog.artifacts.map((artifact) => `${artifact.frontmatter.type}:${artifact.frontmatter.name}`)).toEqual([
      "context:preamble",
      "rule:rules",
    ]);
    expect(catalog.artifacts[0].body).toContain("Never overwrite unknown work.");
    expect(catalog.warnings).toContain('section "Preamble" cataloged as context because no stronger type matched');
  });



  test("excludes managed gentle-ai protocol blocks before filtering transient-looking headings", () => {
    const catalog = catalogAgentsMarkdown(`<!-- gentle-ai:engram-protocol -->
## Engram Persistent Memory — Protocol

Before ending, call mem_session_summary:

## Goal
[What we were working on]

## Next Steps
[What remains]
<!-- /gentle-ai:engram-protocol -->

## Next Steps

Ship the previous sprint.
`);

    expect(catalog.artifacts).toEqual([]);
    expect(catalog.skipped).toEqual([
      { title: "gentle-ai:engram-protocol", disposition: "exclude", reason: "managed gentle-ai region excluded from import" },
      {
        title: "Next Steps",
        disposition: "exclude",
        reason: "looks like session/runtime state rather than durable profile behavior",
      },
    ]);
  });

  test("projects mixed-safe managed regions before cataloging human sections", () => {
    const source = `## Rules

Human before.
<!-- gentle-ai:sdd-orchestrator -->
Managed outer.
<!-- gentle-ai:custom-agent:name -->
Managed nested.
<!-- /gentle-ai:custom-agent:name -->
<!-- /gentle-ai:sdd-orchestrator -->
Human after.
<!-- BEGIN:SYNAPTIC -->
Managed Synaptic content.
<!-- END:SYNAPTIC -->

## Workflow

Ship safely.
`;
    const inspection = inspectManagedRegions(source);
    const projection = projectImportableMarkdown(source, inspection);
    const catalog = catalogAgentsMarkdown(source);

    expect(inspection.classification).toBe("mixed-safe");
    expect(projection.markdown).toBe("## Rules\n\nHuman before.\n\nHuman after.\n\n\n## Workflow\n\nShip safely.\n");
    expect(catalog.artifacts.map((artifact) => artifact.frontmatter.name)).toEqual(["rules", "workflow"]);
    expect(catalog.artifacts.map((artifact) => artifact.body).join("\n")).not.toContain("Managed");
    expect(catalog.skipped.slice(0, 2)).toEqual([
      { title: "gentle-ai:sdd-orchestrator", disposition: "exclude", reason: "managed gentle-ai region excluded from import" },
      { title: "synaptic:document", disposition: "exclude", reason: "managed synaptic region excluded from import" },
    ]);
  });

  test("excludes standalone transient sections from durable AGENTS.md artifacts", () => {
    const catalog = catalogAgentsMarkdown("## Rules\n\nAlways verify.\n\n## Goal\n\nFinish yesterday's task.\n");

    expect(catalog.artifacts.map((artifact) => artifact.frontmatter.name)).toEqual(["rules"]);
    expect(catalog.skipped.map((section) => section.title)).toEqual(["Goal"]);
  });

  test("deduplicates cataloged section names before assimilation", () => {
    const catalog = catalogAgentsMarkdown("# AGENTS.md\n\n## Rules\n\nFirst.\n\n## Rules\n\nSecond.\n");

    expect(catalog.artifacts.map((artifact) => artifact.frontmatter.name)).toEqual(["rules", "rules-2"]);
  });

  test("preserves ambiguous AGENTS.md sections as context and reports ambiguity", () => {
    const catalog = catalogAgentsMarkdown("# AGENTS.md\n\n## Strange Magic\n\nDo the unusual thing.\n");

    expect(catalog.artifacts[0].frontmatter).toMatchObject({
      name: "strange-magic",
      type: "context",
    });
    expect(catalog.warnings).toEqual([
      'section "Strange Magic" cataloged as context because no stronger type matched',
    ]);
  });
});


describe("import source safety", () => {
  test("blocks generated output before assimilation unless force is explicit", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-import-source-"));
    const sourcePath = join(root, "AGENTS.md");
    try {
      await Bun.write(sourcePath, "<!-- fragment: rules/safety.md (repo) -->\n## Rules\n\nGenerated.\n");
      const scan = await scanAgentSetup({ cwd: root, homeDir: join(root, "home"), extraPaths: [sourcePath] });

      await expect(assertImportableSource({ scan, sourcePath }))
        .rejects.toThrow("Refusing to import generated agent output");
      await expect(assertImportableSource({ scan, sourcePath, force: true }))
        .resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("classifies managed sources and keeps force from bypassing malformed rejection", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-managed-source-"));
    const paths = {
      mixed: join(root, "mixed.md"),
      foreign: join(root, "foreign.md"),
      canonical: join(root, "canonical.md"),
      legacy: join(root, "legacy.md"),
      malformed: join(root, "malformed.md"),
    };
    try {
      await Bun.write(paths.mixed, "## Rules\n\nHuman.\n<!-- gentle-ai:persona -->\nManaged.\n<!-- /gentle-ai:persona -->\n");
      await Bun.write(paths.foreign, "<!-- gentle-ai:persona -->\nManaged.\n<!-- /gentle-ai:persona -->\n");
      await Bun.write(paths.canonical, "<!-- gentle-ai-overlay:gentlesmith -->\nGenerated.\n<!-- /gentle-ai-overlay:gentlesmith -->\n");
      await Bun.write(paths.legacy, "<!-- agents-system:start -->\nLegacy.\n<!-- agents-system:end -->\n");
      await Bun.write(paths.malformed, "## Rules\n\nHuman.\n<!-- gentle-ai:unclosed -->\nManaged.\n");
      const scan = await scanAgentSetup({ cwd: root, homeDir: join(root, "home"), extraPaths: Object.values(paths) });
      const byPath = new Map(scan.candidates.map((candidate) => [candidate.path, candidate]));

      expect(byPath.get(paths.mixed)?.managedClassification).toBe("mixed-safe");
      expect(byPath.get(paths.foreign)?.managedClassification).toBe("foreign-only");
      expect(byPath.get(paths.canonical)).toMatchObject({ kind: "generated", managedClassification: "gentlesmith-owned" });
      expect(byPath.get(paths.legacy)).toMatchObject({ kind: "generated", managedClassification: "gentlesmith-owned" });
      expect(byPath.get(paths.malformed)?.managedClassification).toBe("malformed");
      await expect(assertImportableSource({ scan, sourcePath: paths.foreign })).rejects.toThrow("foreign-only");
      await expect(assertImportableSource({ scan, sourcePath: paths.foreign, force: true })).resolves.toBeUndefined();
      await expect(assertImportableSource({ scan, sourcePath: paths.malformed, force: true })).rejects.toThrow("malformed managed regions");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});


describe("profile v1 CLI vertical", () => {
  test("renders a v1 profile through the markdown adapter without writing files", async () => {
    const output = await runProfileV1Command([
      "render",
      "--profile",
      join(fixtures, "basic", "gentlesmith.profile.yaml"),
      "--target",
      "codex",
    ]);
    const expected = await readTextFixture(join(fixtures, "basic", "expected", "codex.md"));

    expect(output).toBe(expected);
  });

  test("catalogs AGENTS.md as JSON for reviewable profile assimilation", async () => {
    const output = await runProfileV1Command([
      "catalog-agents",
      "--source",
      join(fixtures, "agents-md", "AGENTS.md"),
      "--json",
    ]);
    const parsed = JSON.parse(output);

    expect(parsed.artifacts.map((artifact: { frontmatter: { name: string } }) => artifact.frontmatter.name))
      .toContain("product-direction");
    expect(parsed.warnings).toEqual([]);
  });

  test("inspects a v1 profile as JSON for graph/portability review", async () => {
    const output = await runProfileV1Command([
      "inspect",
      "--profile",
      join(fixtures, "basic", "gentlesmith.profile.yaml"),
      "--json",
    ]);
    const parsed = JSON.parse(output);

    expect(parsed.profile.name).toBe("jarvis-portable");
    expect(parsed.capabilities.map((capability: { id: string }) => capability.id)).toEqual(["context7", "coolify-api"]);
    expect(parsed.environment).toContainEqual(expect.objectContaining({ capability: "coolify-api", name: "COOLIFY_TOKEN", secret: true }));
    expect(parsed.nodes.map((node: { id: string; exposure: string; privacy: string }) => ({
      id: node.id,
      exposure: node.exposure,
      privacy: node.privacy,
    }))).toEqual([
      { id: "safety", exposure: "embed", privacy: "public" },
      { id: "coolify-deploy", exposure: "embed", privacy: "public" },
      { id: "coolify-manager", exposure: "mention", privacy: "public" },
      { id: "context7", exposure: "none", privacy: "public" },
    ]);
    expect(parsed.portability.exportable).toBe(false);
    expect(parsed.portability.issues).toContainEqual({
      kind: "capability",
      artifact: "coolify-api",
      privacy: "private",
      path: "capabilities.coolify-api",
    });
  });

  test("inspects private/local artifacts with portability warnings", async () => {
    const output = await runProfileV1Command([
      "inspect",
      "--profile",
      join(fixtures, "private", "gentlesmith.profile.yaml"),
    ]);

    expect(output).toContain("Profile: private-profile");
    expect(output).toContain("Portability: blocked for public export");
    expect(output).toContain("- artifact: local-toolchain (local) artifacts/context/local-toolchain.md");
  });
});




describe("setup scan", () => {
  test("classifies personal, generated, and project instruction sources", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-scan-"));
    const home = join(root, "home");
    const cwd = join(root, "workspace");
    await mkdir(join(home, ".codex"), { recursive: true });
    await mkdir(join(home, ".claude", "mcp"), { recursive: true });
    await mkdir(join(home, ".gemini"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await Bun.write(join(home, ".codex", "AGENTS.md"), "## Rules\n\nAlways verify.\n\n## Goal\n\nTemporary task.\n");
    await Bun.write(join(home, ".codex", "config.toml"), `[mcp_servers.engram]\ncommand = "/opt/homebrew/bin/engram"\n\nnotify = ["notify-bin"]\n`);
    await Bun.write(join(home, ".codex", "agents.md"), "## Rules\n\nAlways verify.\n\n## Goal\n\nTemporary task.\n");
    await Bun.write(join(home, ".claude", "CLAUDE.md"), "<!-- gentle-ai-overlay:gentlesmith -->\n\n## Rules\n\nGenerated.\n");
    await Bun.write(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [] }, enabledPlugins: { "engram@engram": true } }));
    await Bun.write(join(home, ".claude", "mcp", "engram.json"), "{}");
    await Bun.write(join(home, ".gemini", "GEMINI.md"), "## Rules\n\nPrefer concise answers.\n");
    await Bun.write(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { context7: {}, engram: {} } }));
    await Bun.write(join(cwd, "AGENTS.md"), "## Workspace Direction\n\nProject-only rules.\n");

    try {
      const result = await scanAgentSetup({ cwd, homeDir: home });
      const byPath = new Map(result.candidates.map((candidate) => [candidate.path, candidate]));

      expect(byPath.get(join(home, ".codex", "AGENTS.md"))?.kind).toBe("personal-system");
      expect(byPath.get(join(home, ".codex", "AGENTS.md"))?.recommended).toBe(true);
      expect(byPath.get(join(home, ".codex", "AGENTS.md"))?.sections.exclude).toBe(1);
      expect(byPath.get(join(home, ".gemini", "GEMINI.md"))?.kind).toBe("personal-system");
      expect(byPath.get(join(home, ".gemini", "GEMINI.md"))?.recommended).toBe(false);
      expect(byPath.get(join(home, ".claude", "CLAUDE.md"))?.kind).toBe("generated");
      expect(byPath.get(join(home, ".claude", "CLAUDE.md"))?.recommended).toBe(false);
      expect(byPath.get(join(home, ".claude", "CLAUDE.md"))?.sections.import).toBe(0);
      expect(byPath.get(join(home, ".claude", "CLAUDE.md"))?.sections.review).toBe(0);
      expect(byPath.get(join(home, ".claude", "CLAUDE.md"))?.managedClassification).toBe("malformed");
      expect(byPath.get(join(cwd, "AGENTS.md"))?.kind).toBe("project-overlay");
      expect(result.warnings).toContain(`skipped duplicate source ${join(home, ".codex", "agents.md")}; same content as ${join(home, ".codex", "AGENTS.md")}`);
      expect(result.capabilities).toContainEqual(expect.objectContaining({ target: "claude", kind: "hook", id: "UserPromptSubmit" }));
      expect(result.capabilities).toContainEqual(expect.objectContaining({ target: "claude", kind: "plugin", id: "engram@engram" }));
      expect(result.capabilities).toContainEqual(expect.objectContaining({ target: "claude", kind: "mcp", id: "engram" }));
      expect(result.capabilities).toContainEqual(expect.objectContaining({ target: "gemini", kind: "mcp", id: "context7" }));
      expect(result.skills).toEqual([]);
      expect(result.nextAction).toEqual({
        kind: "import-recommended",
        command: "gentlesmith import jarvis",
        sourcePath: join(home, ".codex", "AGENTS.md"),
        note: "Draft a target-neutral profile from the highest-ranked personal/system source.",
      });

      const rendered = renderScanResult(result);
      expect(rendered).toContain("gentlesmith — scan");
      expect(rendered).toContain("Sources: 4 found");
      expect(rendered).toContain("Skills: 0 detected");
      expect(rendered).toContain("Recommended source:");
      expect(rendered).toContain("Details:");
      expect(rendered).not.toContain("Agent instruction files:");

      const verbose = renderScanResult(result, { verbose: true });
      expect(verbose).toContain("Agent instruction files:");
      expect(verbose).toContain("Profile source guidance:");
      expect(verbose).toContain("No agent is the master.");
      expect(verbose).toContain("Recommended next step:");
      expect(verbose).toContain("Detected capabilities:");
      expect(verbose).toContain("  codex:");
      expect(verbose).toContain("    - hook:notify");
      expect(rendered).toContain("gentlesmith import jarvis");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("returns a structured manual browse action when no starter source is safe", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-scan-empty-"));
    try {
      const result = await scanAgentSetup({ cwd: root, homeDir: join(root, "home") });

      expect(result.nextAction).toEqual({
        kind: "browse-manual",
        command: "gentlesmith browse",
        note: "Choose a source manually because no safe personal/system source was selected.",
      });
      expect(renderScanResult(result)).toContain("gentlesmith browse");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("coach cleanup", () => {
  test("builds a deterministic cleanup plan from scan state", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-coach-"));
    const home = join(root, "home");
    const cwd = join(root, "workspace");
    await mkdir(join(home, ".codex"), { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await Bun.write(join(home, ".codex", "AGENTS.md"), "## Rules\n\nAlways verify.\n");
    await Bun.write(join(home, ".claude", "CLAUDE.md"), "<!-- fragment: rules/safety.md (repo) -->\n\n## Rules\n\nGenerated.\n");
    await Bun.write(join(home, ".codex", "config.toml"), `[mcp_servers.engram]\ncommand = "engram"\n\nnotify = ["notify-bin"]\n`);

    try {
      const scan = await scanAgentSetup({ cwd, homeDir: home });
      const brief = buildScanBrief(scan);
      const plan = buildCleanupPlan(scan);
      const rendered = renderCleanupPlan(plan);

      expect(brief.sources).toMatchObject({ personal: 1, generated: 1 });
      expect(brief.recommendedSource?.path).toBe(join(home, ".codex", "AGENTS.md"));
      expect(plan.findings).toContain("2 instruction source(s) found: 1 personal, 1 generated, 0 project overlay(s).");
      expect(plan.recommendedActions).toContain("Draft a target-neutral profile from the recommended personal/system source.");
      expect(plan.suggestedCommands).toContain("gentlesmith import jarvis");
      expect(plan.risks).toContain("Generated outputs may contain stale or already-rendered instructions; importing them can duplicate or fossilize behavior.");
      expect(rendered).toContain("gentlesmith — coach cleanup");
      expect(rendered).toContain("Agent handoff:");
      expect(renderCleanupPlan(plan, { includePrompt: true })).toContain("Act as a Gentlesmith profile architect.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("discloses what was redacted before the prompt reached the engine", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-coach-redactions-"));
    try {
      const plan = buildCleanupPlan(await scanAgentSetup({ cwd: root, homeDir: root }));
      const proposal = { engine: "codex" as const, content: "Proposal.", metrics: { durationMs: 5 } };
      const redacted = renderCleanupResult({ plan, proposal: { ...proposal, redactions: { secrets: { "github-token": 2, "inline-assignment": 1 }, homePaths: 4 } } });
      expect(redacted).toContain("Redacted before sending to the engine: 3 secret values (github-token 2, inline-assignment 1) · 4 home paths");
      expect(renderCleanupResult({ plan, proposal: { ...proposal, redactions: { secrets: {}, homePaths: 1 } } }))
        .toContain("Redacted before sending to the engine: 0 secret values · 1 home path");
      expect(renderCleanupResult({ plan, proposal })).not.toContain("Redacted before sending");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("writes a reviewable cleanup handoff markdown", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-coach-out-"));
    const home = join(root, "home");
    const cwd = join(root, "workspace");
    const outPath = join(root, "cleanup.md");
    const originalHome = process.env.HOME;
    await mkdir(join(home, ".codex"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await Bun.write(join(home, ".codex", "AGENTS.md"), "## Rules\n\nAlways verify.\n");

    try {
      process.env.HOME = home;
      const previousCwd = process.cwd();
      process.chdir(cwd);
      try {
        await withMutedConsole(() => runCoach(["cleanup", "--out", outPath]));
      } finally {
        process.chdir(previousCwd);
      }

      const handoff = await readFile(outPath, "utf8");
      expect(handoff).toContain("gentlesmith — coach cleanup");
      expect(handoff).toContain("Agent handoff prompt:");
      expect(handoff).toContain("Act as a Gentlesmith profile architect.");
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Profile v1 application use cases", () => {
  test("modularizes AGENTS.md into a UI-ready result model", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-app-modularize-"));
    try {
      const result = await modularizeAgentsProfile({
        sourcePath: join(fixtures, "agents-md", "AGENTS.md"),
        outDir,
        profileName: "ui-ready-profile",
        dryRun: true,
      });

      expect(result).toMatchObject({
        profileName: "ui-ready-profile",
        outDir,
        wroteFiles: false,
        targetName: undefined,
      });
      expect(result.manifestPath).toBe(join(outDir, "gentlesmith.profile.yaml"));
      expect(result.nextCommands.inspect).toContain("gentlesmith v1 inspect --profile");
      expect(result.nextCommands.render).toContain("--target <target>");
      expect(result.nextCommands.exportReview).toContain("gentlesmith export --profile");
      expect(result.nextCommands.exportPublic).toContain("--public");
      expect(result.nextCommands.addTarget).toBeUndefined();
      expect(result.nextCommands.bindTarget).toBeUndefined();
      expect(result.nextCommands.previewSync).toBeUndefined();
      expect(result.nextCommands.applySync).toBeUndefined();
      expect(result.artifacts.map((artifact) => `${artifact.type}:${artifact.name}`)).toContain("workflow:verification");
      await expect(readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).rejects.toThrow();
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});


describe("import command", () => {
  test("refuses generated agent output and unaudited force imports", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-import-generated-"));
    const home = join(root, "home");
    const cwd = join(root, "workspace");
    const source = join(cwd, "AGENTS.md");
    const outDir = join(root, "draft");
    const originalHome = process.env.HOME;

    await mkdir(cwd, { recursive: true });
    await Bun.write(source, "<!-- gentle-ai-overlay:gentlesmith -->\n\n## Rules\n\nRendered output.\n<!-- /gentle-ai-overlay:gentlesmith -->\n\n## Rules\n\nHuman remainder.\n");

    try {
      process.env.HOME = home;
      const previousCwd = process.cwd();
      process.chdir(cwd);
      try {
        await expect(withMutedConsole(() => runImport(["jarvis", "--source", source, "--out", outDir])))
          .rejects.toThrow("Refusing to import generated agent output");
        await expect(withMutedConsole(() => runImport(["jarvis", "--source", source, "--out", outDir, "--force"])))
          .rejects.toThrow("--force cannot bypass import ownership");
      } finally {
        process.chdir(previousCwd);
      }
      await expect(readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).rejects.toThrow();
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects malformed managed sources with force before creating a bundle", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-import-malformed-"));
    const home = join(root, "home");
    const source = join(root, "AGENTS.md");
    const outDir = join(root, "draft");
    const originalHome = process.env.HOME;

    await Bun.write(source, "## Rules\n\nHuman.\n<!-- gentle-ai:unclosed -->\nManaged.\n");
    try {
      process.env.HOME = home;
      await expect(withMutedConsole(() => runImport(["jarvis", "--source", source, "--out", outDir, "--force"])))
        .rejects.toThrow("malformed managed regions");
      await expect(readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).rejects.toThrow();
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("imports the recommended personal source as a neutral profile by default", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-import-neutral-"));
    const home = join(root, "home");
    const cwd = join(root, "workspace");
    const outDir = join(root, "draft");
    const originalHome = process.env.HOME;

    await mkdir(join(home, ".codex"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await Bun.write(join(home, ".codex", "AGENTS.md"), "## Rules\n\nAlways verify.\n\n## Goal\n\nTemporary task.\n");
    await Bun.write(join(home, ".codex", "config.toml"), `[mcp_servers.engram]\ncommand = "/opt/homebrew/bin/engram"\n\nnotify = ["notify-bin"]\n`);

    try {
      process.env.HOME = home;
      const previousCwd = process.cwd();
      process.chdir(cwd);
      try {
        await withMutedConsole(() => runImport(["jarvis", "--out", outDir]));
      } finally {
        process.chdir(previousCwd);
      }

      const manifest = await readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8");
      expect(manifest).toContain("name: jarvis");
      expect(manifest).toContain("artifacts/rules/rules.md");
      expect(manifest).not.toContain("capabilities:");
      expect(manifest).not.toContain("targets:");
      await expect(readFile(join(outDir, "artifacts", "context", "goal.md"), "utf8")).rejects.toThrow();
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("imports target-specific capabilities only when a target is requested", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-import-"));
    const home = join(root, "home");
    const cwd = join(root, "workspace");
    const outDir = join(root, "draft");
    const originalHome = process.env.HOME;

    await mkdir(join(home, ".codex"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await Bun.write(join(home, ".codex", "AGENTS.md"), "## Rules\n\nAlways verify.\n\n## Goal\n\nTemporary task.\n");
    await Bun.write(join(home, ".codex", "config.toml"), `[mcp_servers.engram]\ncommand = "/opt/homebrew/bin/engram"\n\nnotify = ["notify-bin"]\n`);

    try {
      process.env.HOME = home;
      const previousCwd = process.cwd();
      process.chdir(cwd);
      try {
        await withMutedConsole(() => runImport(["jarvis", "--out", outDir, "--target", "codex"]));
      } finally {
        process.chdir(previousCwd);
      }

      const manifest = await readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8");
      expect(manifest).toContain("name: jarvis");
      expect(manifest).toContain("artifacts/rules/rules.md");
      expect(manifest).toContain("capabilities:");
      expect(manifest).toContain("id: codex-mcp-engram");
      expect(manifest).toContain("id: codex-hook-notify");
      await expect(readFile(join(outDir, "artifacts", "context", "goal.md"), "utf8")).rejects.toThrow();
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("forge Profile v1 assimilation UX", () => {
  test("forges an AGENTS.md modularization draft through the primary forge surface", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-forge-agents-"));
    try {
      await withMutedConsole(() => runForge([
        "--from-agents",
        join(fixtures, "agents-md", "AGENTS.md"),
        "--out",
        outDir,
        "--name",
        "Jarvis Draft",
      ]));

      const manifest = await readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8");
      expect(manifest).toContain("name: jarvis-draft");
      expect(manifest).not.toContain("adapter: markdown-managed-block");
      expect(manifest).toContain("artifacts/context/product-direction.md");

      const inspect = await runProfileV1Command([
        "inspect",
        "--profile",
        join(outDir, "gentlesmith.profile.yaml"),
      ]);
      expect(inspect).toContain("Profile: jarvis-draft");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("rejects forge AGENTS.md names that slugify to empty", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-forge-agents-invalid-name-"));
    try {
      await expect(withMutedConsole(() => runForge([
        "--from-agents",
        join(fixtures, "agents-md", "AGENTS.md"),
        "--out",
        outDir,
        "--name",
        "!!!",
      ]))).rejects.toThrow("--name must contain at least one letter or number");
      await expect(readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).rejects.toThrow();
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("does not treat --from-agents value as a profile name", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-forge-agents-default-name-"));
    try {
      await withMutedConsole(() => runForge([
        "--from-agents",
        join(fixtures, "agents-md", "AGENTS.md"),
        "--out",
        outDir,
      ]));

      const manifest = await readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8");
      expect(manifest).toContain("name: agents-md-profile");
      expect(manifest).not.toContain("name: agents-md\n");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("previews forge AGENTS.md modularization without writing", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "gentlesmith-forge-agents-dry-"));
    try {
      await withMutedConsole(() => runForge([
        "--from-agents",
        join(fixtures, "agents-md", "AGENTS.md"),
        "--out",
        outDir,
        "--name",
        "Jarvis Dry",
        "--dry-run",
      ]));

      await expect(readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).rejects.toThrow();
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});

async function withMutedConsole<T>(fn: () => Promise<T>): Promise<T> {
  const originalLog = console.log;
  try {
    console.log = () => undefined;
    return await fn();
  } finally {
    console.log = originalLog;
  }
}
