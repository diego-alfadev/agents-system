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
  await Bun.write(join(project, "AGENTS.md"), "project rules\n<!-- gentle-ai:persona -->\nbody\n<!-- /gentle-ai:persona -->\n");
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

test("audit --json prints the audit with blocks and ownership and writes nothing", async () => {
  const state = await fixture();
  const before = await snapshot(state.root);
  const result = cli(state, ["--json"]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const map = JSON.parse(result.stdout.toString());
  expect(map.schema).toBe("gentlesmith.audit/v1");
  expect(map.agents.map((agent: { id: string }) => agent.id)).toEqual(["claude-code", "codex", "opencode"]);
  const claudeUser = map.entries.find((entry: { path: string; agent: string }) => entry.agent === "claude-code" && entry.path === join(state.home, ".claude", "CLAUDE.md"));
  expect(claudeUser).toMatchObject({ status: "loaded", artifactKind: "instructions", scope: "user", present: true });
  expect(Object.keys(claudeUser).sort()).toEqual(expect.arrayContaining(["agent", "artifactKind", "scope", "path", "present", "order", "loadTiming", "status", "source"]));
  expect(claudeUser.blocks).toEqual([{ owner: "user", startByte: 0, bytes: 10, startLine: 1, endLine: 1 }]);
  const codexProject = map.entries.find((entry: { path: string; agent: string }) => entry.agent === "codex" && entry.path === join(state.project, "AGENTS.md"));
  expect(codexProject.blocks.map((block: { owner: string }) => block.owner)).toEqual(["user", "gentle-ai", "user"]);
  expect(map.agents.find((agent: { id: string }) => agent.id === "codex").ownership).toEqual({ user: 15, "gentle-ai": 59, gentlesmith: 0, synaptic: 0, unknown: 0 });
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit human output lists blocks under each loaded file and writes nothing", async () => {
  const state = await fixture();
  const before = await snapshot(state.root);
  const result = cli(state, ["--agent", "codex"]);
  expect(result.exitCode).toBe(0);
  const out = result.stdout.toString();
  expect(out).toMatch(/user\s+L1-1\s+14 B/);
  expect(out).toMatch(/gentle-ai\s+L2-4\s+59 B\s+gentle-ai:persona/);
  expect(out).toContain("ownership (loaded bytes): user 15");
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit rejects unknown options instead of ignoring them", async () => {
  const state = await fixture();
  const result = cli(state, ["--agent=codex"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("Unknown option");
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
