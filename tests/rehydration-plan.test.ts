import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
      status: "missing-external",
      action: "request-external-install",
    }));
    expect(plan.items).toContainEqual(expect.objectContaining({
      kind: "skill",
      id: "personal-finance-portfolio-manager",
      target: "claude",
      status: "missing-external",
      action: "request-external-install",
    }));
    expect(JSON.stringify(plan)).not.toContain("brew install");
    expect(plan.summary).toEqual({ present: 2, missingExternal: 2, missingAdapter: 0 });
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
    });

    expect(plan.items).toEqual([expect.objectContaining({
      status: "missing-adapter",
      action: "await-adapter",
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
    });

    expect(plan.items).toEqual([expect.objectContaining({
      id: "notify",
      target: "codex",
      status: "missing-external",
    })]);
  });

  test("exposes a read-only rehydration plan through Profile v1 CLI", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-rehydrate-cli-"));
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
        "    targets: [codex]",
        "",
      ].join("\n"));
      await mkdir(join(root, ".codex"), { recursive: true });
      await Bun.write(join(root, ".codex", "config.toml"), "[mcp_servers.engram]\ncommand = 'engram'\n");

      const output = JSON.parse(await runProfileV1Command([
        "rehydrate",
        "--profile",
        profilePath,
        "--home",
        root,
        "--json",
      ]));

      expect(output.readOnly).toBe(true);
      expect(output.items).toEqual([expect.objectContaining({
        id: "engram",
        target: "codex",
        status: "present",
      })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
