import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");

async function snapshot(dir: string, out = new Map<string, string>()): Promise<Map<string, string>> {
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name);
    const info = await lstat(path);
    out.set(path, `${info.mode}:${info.size}:${info.mtimeMs}`);
    if (info.isDirectory()) await snapshot(path, out);
  }
  return out;
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-audit-")));
  const home = join(root, "home");
  const runtime = join(root, "runtime");
  const project = join(root, "proj");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(runtime);
  await Bun.write(join(home, ".claude", "CLAUDE.md"), "user rules");
  await Bun.write(join(project, "AGENTS.md"), "project rules");
  return { root, home, runtime, project };
}

function cli(state: Awaited<ReturnType<typeof fixture>>, args: string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", join(repo, "bin/distribute.ts"), "audit", ...args],
    cwd: state.project,
    env: { HOME: state.home, GENTLESMITH_HOME: state.runtime, PATH: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "" },
    stdout: "pipe", stderr: "pipe",
  });
}

test("audit --json prints the load map and writes nothing", async () => {
  const state = await fixture();
  const before = await snapshot(state.root);
  const result = cli(state, ["--json"]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const map = JSON.parse(result.stdout.toString());
  expect(map.schema).toBe("gentlesmith.load-map/v1");
  expect(map.agents.map((agent: { id: string }) => agent.id)).toEqual(["claude-code", "codex", "opencode"]);
  const claudeUser = map.entries.find((entry: { path: string; agent: string }) => entry.agent === "claude-code" && entry.path === join(state.home, ".claude", "CLAUDE.md"));
  expect(claudeUser).toMatchObject({ status: "loaded", artifactKind: "instructions", scope: "user", present: true });
  expect(Object.keys(claudeUser).sort()).toEqual(expect.arrayContaining(["agent", "artifactKind", "scope", "path", "present", "order", "loadTiming", "status", "source"]));
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit --agent filters the human list", async () => {
  const state = await fixture();
  const result = cli(state, ["--agent", "codex"]);
  expect(result.exitCode).toBe(0);
  const out = result.stdout.toString();
  expect(out).toContain("codex");
  expect(out).toContain(join(state.project, "AGENTS.md"));
  expect(out).not.toContain("claude-code");
});

test("audit rejects an unknown agent", async () => {
  const state = await fixture();
  const result = cli(state, ["--agent", "nope"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("Unknown agent");
});
