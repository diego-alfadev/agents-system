import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLoadMap } from "../src/application/load-map";
import { buildAudit } from "../src/application/audit";
import { createNodeLoadMapFs } from "../src/adapters/node-load-map-fs";

async function tree() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-load-map-")));
  const home = join(root, "home");
  const project = join(home, "proj");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(join(home, ".claude"), { recursive: true });
  await Bun.write(join(root, "shared.md"), "shared persona");
  await symlink(join(root, "shared.md"), join(home, ".claude", "CLAUDE.md"));
  await Bun.write(join(project, "AGENTS.md"), "project agents");
  return { root, home, project };
}

describe("buildLoadMap", () => {
  test("returns a JSON-serialisable v1 map with resolved symlink paths", async () => {
    const { root, home, project } = await tree();
    const map = buildLoadMap({ home, cwd: project, env: {}, platform: "linux", systemRoot: root }, createNodeLoadMapFs());
    expect(map.schema).toBe("gentlesmith.load-map/v1");
    expect(map.rulesCheckedAt).toBe("2026-12-06");
    expect(map.agents.map((agent) => agent.id)).toEqual(["claude-code", "codex", "opencode"]);
    expect(JSON.parse(JSON.stringify(map))).toEqual(map);
    const userClaude = map.entries.find((entry) => entry.agent === "claude-code" && entry.path === join(home, ".claude", "CLAUDE.md"));
    expect(userClaude).toMatchObject({ status: "loaded", resolvedPath: join(root, "shared.md"), sizeBytes: 14 });
    const codexProject = map.entries.find((entry) => entry.agent === "codex" && entry.path === join(project, "AGENTS.md"));
    expect(codexProject?.status).toBe("loaded");
  });

  test("filters by agent", async () => {
    const { root, home, project } = await tree();
    const map = buildLoadMap({ home, cwd: project, env: {}, platform: "linux", systemRoot: root }, createNodeLoadMapFs(), { agents: ["codex"] });
    expect(map.agents.map((agent) => agent.id)).toEqual(["codex"]);
    expect(new Set(map.entries.map((entry) => entry.agent))).toEqual(new Set(["codex"]));
  });
});

describe("buildAudit", () => {
  test("attributes blocks of loaded instructions and sums loaded bytes per owner and agent", async () => {
    const { root, home, project } = await tree();
    await mkdir(join(home, ".codex"), { recursive: true });
    const region = "<!-- gentle-ai:persona -->\n" + "g".repeat(20 * 1024) + "\n<!-- /gentle-ai:persona -->\n";
    await Bun.write(join(home, ".codex", "AGENTS.md"), "user head\n" + region);
    const projectText = "intro\n<!-- gentle-ai-overlay:gentlesmith -->\n" + "s".repeat(20 * 1024) + "\n<!-- /gentle-ai-overlay:gentlesmith -->\ntail\n";
    await Bun.write(join(project, "AGENTS.md"), projectText);
    const audit = buildAudit({ home, cwd: project, env: {}, platform: "linux", systemRoot: root }, createNodeLoadMapFs(), { agents: ["codex"] });

    expect(audit.schema).toBe("gentlesmith.audit/v1");
    expect(JSON.parse(JSON.stringify(audit))).toEqual(audit);
    const [globalEntry, projectEntry] = audit.entries.filter((entry) => entry.artifactKind === "instructions" && entry.present);
    expect(globalEntry.blocks?.map((block) => block.owner)).toEqual(["user", "gentle-ai", "user"]);
    expect(globalEntry.blocks?.every((block) => block.cap === undefined)).toBe(true);
    expect(projectEntry.status).toBe("truncated");
    const loaded = 32 * 1024 - globalEntry.sizeBytes!;
    expect(projectEntry.loadedBytes).toBe(loaded);
    expect(projectEntry.blocks?.map(({ owner, cap }) => ({ owner, cap }))).toEqual([
      { owner: "user", cap: "inside" },
      { owner: "gentlesmith", cap: "partial" },
      { owner: "user", cap: "beyond" },
    ]);
    expect(audit.agents[0].ownership).toEqual({
      user: "user head\n".length + 1 + "intro\n".length,
      gentlesmith: loaded - "intro\n".length,
      "gentle-ai": region.length - 1,
      synaptic: 0,
      unknown: 0,
    });
    expect(audit.entries.filter((entry) => entry.artifactKind === "settings").every((entry) => entry.blocks === undefined)).toBe(true);
  });
});

describe("token cost with imports", () => {
  test("counts an imported file once as its own entry and does not add it to the importer", async () => {
    const { root, home, project } = await tree();
    await Bun.write(join(project, "CLAUDE.md"), "see @extra.md\n");
    await Bun.write(join(project, "extra.md"), "x".repeat(70));
    const audit = buildAudit({ home, cwd: project, env: {}, platform: "linux", systemRoot: root }, createNodeLoadMapFs(), { agents: ["claude-code"] });
    const importer = audit.entries.find((entry) => entry.path === join(project, "CLAUDE.md"));
    const imported = audit.entries.find((entry) => entry.path === join(project, "extra.md"));
    expect(imported?.reason).toContain("imported by");
    expect(importer?.cost.sessionStartBytes).toBe(14);
    expect(imported?.cost.sessionStartBytes).toBe(70);
    const total = audit.entries.reduce((sum, entry) => sum + entry.cost.sessionStartBytes, 0);
    expect(audit.agents[0].cost.sessionStartBytes).toBe(total);
  });
});
