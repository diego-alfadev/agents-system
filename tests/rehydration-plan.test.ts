import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProfileManifestV1 } from "../src/domain/profile";
import { buildRehydrationPlan } from "../src/application/rehydration-plan";
import { runProfileV1Command } from "../bin/profile-v1";

const profile: ProfileManifestV1 = {
  schemaVersion: 1,
  name: "portable-jarvis",
  artifacts: [],
  targets: {
    codex: { adapter: "markdown-managed-block" },
    claude: { adapter: "markdown-managed-block" },
  },
  capabilities: [{
    id: "engram",
    type: "mcp",
    description: "Persistent memory.",
    provider: "gentle-ai",
    ownership: "external",
    portability: "snapshot",
    targets: ["codex", "claude"],
  }],
  skills: [{
    id: "personal-finance-portfolio-manager",
    provider: "gentle-ai-agent-builder",
    ownership: "external",
    portability: "snapshot",
    targets: ["codex", "claude"],
  }],
};

describe("profile rehydration plan", () => {
  test("reports present and missing external resources without generating install commands", () => {
    const plan = buildRehydrationPlan({
      profile,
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
      }],
      environment: {
        availableExecutables: ["engram"],
        environmentVariables: [],
        existingLocalPaths: [],
      },
    });

    expect(plan.items).toContainEqual(expect.objectContaining({
      kind: "capability",
      id: "engram",
      target: "codex",
      status: "present",
      action: "preserve",
    }));
    expect(plan.items).toContainEqual(expect.objectContaining({
      kind: "capability",
      id: "engram",
      target: "claude",
      status: "missing-config",
      action: "review-configuration",
      recipe: expect.objectContaining({ id: "mcp-engram-v1" }),
    }));
    expect(plan.items).toContainEqual(expect.objectContaining({
      kind: "skill",
      id: "personal-finance-portfolio-manager",
      target: "claude",
      status: "externally-managed",
      action: "use-external-manager",
    }));
    expect(JSON.stringify(plan)).not.toContain("brew install");
    expect(plan.summary).toEqual({
      present: 2,
      missingBinary: 0,
      missingConfig: 1,
      requiresSecret: 0,
      externallyManaged: 1,
      unsupported: 0,
    });
    expect(plan.actions).toEqual([
      expect.objectContaining({
        key: "review-configuration:claude",
        resources: [{ kind: "capability", id: "engram", target: "claude" }],
      }),
      expect.objectContaining({
        key: "use-external-manager:gentle-ai-agent-builder",
        resources: [{ kind: "skill", id: "personal-finance-portfolio-manager", target: "claude" }],
      }),
    ]);
  });

  test("does not promise writes for missing Gentlesmith-owned resources", () => {
    const plan = buildRehydrationPlan({
      profile: {
        schemaVersion: 1,
        name: "managed",
        artifacts: [],
        targets: { codex: { adapter: "markdown-managed-block" } },
        capabilities: [{
          id: "custom-mcp",
          type: "mcp",
          description: "Custom MCP.",
          ownership: "gentlesmith",
          targets: ["codex"],
        }],
      },
      capabilities: [],
      skills: [],
      environment: {
        availableExecutables: [],
        environmentVariables: [],
        existingLocalPaths: [],
      },
    });

    expect(plan.items).toEqual([expect.objectContaining({
      status: "unsupported",
      action: "manual-review",
    })]);
  });

  test("does not treat a same-id capability of another type as present", () => {
    const plan = buildRehydrationPlan({
      profile: {
        schemaVersion: 1,
        name: "typed-capability",
        artifacts: [],
        capabilities: [{
          id: "notify",
          type: "hook",
          description: "Turn-ended notification.",
          ownership: "external",
          targets: ["codex"],
        }],
      },
      capabilities: [{
        id: "notify",
        kind: "plugin",
        target: "codex",
        sourcePath: "/home/user/.codex/config.toml",
        status: "detected",
      }],
      skills: [],
      environment: {
        availableExecutables: [],
        environmentVariables: [],
        existingLocalPaths: [],
      },
    });

    expect(plan.items).toEqual([expect.objectContaining({
      id: "notify",
      target: "codex",
      status: "externally-managed",
    })]);
  });

  test("separates missing binaries, required secrets, and target configuration", () => {
    const plan = buildRehydrationPlan({
      profile: {
        schemaVersion: 1,
        name: "new-laptop",
        artifacts: [],
        capabilities: [{
          id: "context7",
          type: "mcp",
          description: "Current documentation.",
          ownership: "external",
          portability: "reinstallable",
          targets: ["claude", "codex"],
        }, {
          id: "coolify-api",
          type: "tool",
          description: "Deployment API.",
          ownership: "adopted",
          targets: ["codex"],
          env: [{ name: "COOLIFY_TOKEN", required: true, secret: true }],
        }],
      },
      capabilities: [],
      skills: [],
      environment: {
        availableExecutables: [],
        environmentVariables: [],
        existingLocalPaths: [],
      },
    });

    expect(plan.items).toContainEqual(expect.objectContaining({
      id: "context7",
      status: "missing-binary",
      action: "acquire-binary",
      blockers: expect.arrayContaining([
        expect.objectContaining({ kind: "binary", name: "npx" }),
        expect.objectContaining({ kind: "configuration", target: "claude" }),
      ]),
      recipe: expect.objectContaining({
        id: "mcp-context7-v2.2.5",
        evidence: { source: "verified-local-contract", verifiedAt: "2026-06-21" },
      }),
    }));
    expect(plan.actions).toContainEqual(expect.objectContaining({
      key: "acquire-binary:npx",
      resources: [
        { kind: "capability", id: "context7", target: "claude" },
        { kind: "capability", id: "context7", target: "codex" },
      ],
      recipeIds: ["mcp-context7-v2.2.5"],
    }));
    expect(plan.items).toContainEqual(expect.objectContaining({
      id: "coolify-api",
      status: "requires-secret",
      action: "provide-secret",
      blockers: [expect.objectContaining({ kind: "environment", name: "COOLIFY_TOKEN", secret: true })],
    }));
  });

  test("uses verified external-manager routes for known gentle-ai assets", () => {
    const plan = buildRehydrationPlan({
      profile: {
        schemaVersion: 1,
        name: "known-plumbing",
        artifacts: [],
        capabilities: [{
          id: "sdd-apply",
          type: "tool",
          description: "SDD apply agent.",
          ownership: "external",
          targets: ["opencode"],
        }],
      },
      capabilities: [],
      skills: [],
      environment: {
        availableExecutables: [],
        environmentVariables: [],
        existingLocalPaths: [],
      },
    });

    expect(plan.items).toEqual([expect.objectContaining({
      id: "sdd-apply",
      provider: undefined,
      managerRoute: "gentle-ai",
      status: "externally-managed",
      blockers: [{ kind: "external-manager", provider: "gentle-ai" }],
    })]);
  });

  test("keeps targetless resources visible as unscoped instead of silently dropping them", () => {
    const plan = buildRehydrationPlan({
      profile: {
        schemaVersion: 1,
        name: "unscoped-resource",
        artifacts: [],
        skills: [{ id: "manual-skill", ownership: "external" }],
      },
      capabilities: [],
      skills: [],
      environment: {
        availableExecutables: [],
        environmentVariables: [],
        existingLocalPaths: [],
      },
    });

    expect(plan.items).toEqual([expect.objectContaining({
      id: "manual-skill",
      target: "unscoped",
      status: "externally-managed",
    })]);
  });

  test("exposes a read-only rehydration plan through Profile v1 CLI", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-rehydrate-cli-"));
    const previousToken = process.env.GENTLESMITH_TEST_TOKEN;
    process.env.GENTLESMITH_TEST_TOKEN = "configured";
    try {
      const profilePath = join(root, "gentlesmith.profile.yaml");
      await Bun.write(profilePath, [
        "schemaVersion: 1",
        "name: portable",
        "artifacts: []",
        "targets:",
        "  codex:",
        "    adapter: markdown-managed-block",
        "capabilities:",
        "  - id: engram",
        "    type: mcp",
        "    description: Persistent memory.",
        "    ownership: external",
        "    portability: reinstallable",
        "    env:",
        "      - name: GENTLESMITH_TEST_TOKEN",
        "        required: true",
        "        secret: true",
        "    targets: [codex]",
        "",
      ].join("\n"));
      await mkdir(join(root, ".codex"), { recursive: true });
      const emptyPath = join(root, "bin");
      await mkdir(emptyPath, { recursive: true });

      const missingBinary = JSON.parse(await runProfileV1Command([
        "rehydrate",
        "--profile",
        profilePath,
        "--home",
        root,
        "--path",
        emptyPath,
        "--json",
      ]));

      expect(missingBinary.readOnly).toBe(true);
      expect(missingBinary.items).toEqual([expect.objectContaining({
        id: "engram",
        target: "codex",
        status: "missing-binary",
      })]);

      await mkdir(join(emptyPath, "engram"));
      const directoryOnPath = JSON.parse(await runProfileV1Command([
        "rehydrate", "--profile", profilePath, "--home", root, "--path", emptyPath, "--json",
      ]));
      expect(directoryOnPath.items).toEqual([expect.objectContaining({ status: "missing-binary" })]);
      await rm(join(emptyPath, "engram"), { recursive: true });

      const executable = join(emptyPath, "engram");
      await Bun.write(executable, "#!/bin/sh\nexit 0\n");
      await chmod(executable, 0o755);
      const missingConfig = JSON.parse(await runProfileV1Command([
        "rehydrate", "--profile", profilePath, "--home", root, "--path", emptyPath, "--json",
      ]));
      expect(missingConfig.items).toEqual([expect.objectContaining({
        status: "missing-config",
      })]);

      await Bun.write(join(root, ".codex", "config.toml"), "[mcp_servers.engram]\ncommand = 'engram'\n");
      const present = JSON.parse(await runProfileV1Command([
        "rehydrate", "--profile", profilePath, "--home", root, "--path", emptyPath, "--json",
      ]));
      expect(present.items).toEqual([expect.objectContaining({
        status: "present",
      })]);

      const cleanEnvironment = JSON.parse(await runProfileV1Command([
        "rehydrate", "--profile", profilePath, "--home", root, "--path", emptyPath, "--clean-env", "--json",
      ]));
      expect(cleanEnvironment.items).toEqual([expect.objectContaining({
        status: "requires-secret",
        blockers: expect.arrayContaining([
          { kind: "environment", name: "GENTLESMITH_TEST_TOKEN", secret: true },
        ]),
      })]);
      expect(JSON.stringify(cleanEnvironment)).not.toContain("configured");
    } finally {
      if (previousToken === undefined) delete process.env.GENTLESMITH_TEST_TOKEN;
      else process.env.GENTLESMITH_TEST_TOKEN = previousToken;
      await rm(root, { recursive: true, force: true });
    }
  });
});
