import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLoadMap } from "../src/application/load-map";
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
