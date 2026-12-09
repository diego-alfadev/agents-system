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

const LEAK = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

async function securityFixture() {
  const state = await fixture();
  await Bun.write(join(state.home, ".claude", "settings.json"), JSON.stringify({
    env: { GITHUB_TOKEN: LEAK },
    permissions: { defaultMode: "bypassPermissions", allow: ["Bash"] },
    hooks: { Stop: [{ hooks: [{ type: "command", command: `notify --token ${LEAK}` }] }] },
  }, null, 2));
  await Bun.write(join(state.home, ".claude.json"), JSON.stringify({ mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN: LEAK } } } }, null, 2));
  await mkdir(join(state.home, ".codex"), { recursive: true });
  await Bun.write(join(state.home, ".codex", "config.toml"), `approval_policy = "never"\nsandbox_mode = "danger-full-access"\n\n[mcp_servers.engram]\ncommand = "engram"\nenv = { ENGRAM_TOKEN = "${LEAK}" }\n`);
  await mkdir(join(state.home, ".config", "opencode"), { recursive: true });
  await Bun.write(join(state.home, ".config", "opencode", "opencode.json"), `{\n  // shell is open\n  "permission": { "bash": "allow" },\n}\n`);
  await Bun.write(join(state.project, ".mcp.json"), "{ not json");
  return state;
}

test("audit reports security findings per agent without printing any secret value", async () => {
  const state = await securityFixture();
  const before = await snapshot(state.root);
  const jsonRun = cli(state, ["--json"]);
  const humanRun = cli(state, []);
  expect(jsonRun.exitCode).toBe(0);
  expect(humanRun.exitCode).toBe(0);
  for (const run of [jsonRun, humanRun]) expect(run.stdout.toString() + run.stderr.toString()).not.toContain(LEAK);

  const audit = JSON.parse(jsonRun.stdout.toString());
  const find = (agent: string, code: string) => audit.findings.filter((item: { agent: string; code: string }) => item.agent === agent && item.code === code);
  const settings = join(state.home, ".claude", "settings.json");
  expect(find("claude-code", "github-token")).toEqual(expect.arrayContaining([expect.objectContaining({ path: settings, line: 3, severity: "high", category: "secret" })]));
  expect(find("claude-code", "bypass-default-mode")).toHaveLength(1);
  expect(find("claude-code", "blanket-shell-allow")).toHaveLength(1);
  expect(find("claude-code", "hook-command")).toHaveLength(1);
  expect(find("claude-code", "mcp-literal-secret")).toEqual([expect.objectContaining({ path: join(state.home, ".claude.json") })]);
  expect(find("claude-code", "unparseable")).toEqual([expect.objectContaining({ path: join(state.project, ".mcp.json"), category: "config" })]);
  expect(find("codex", "full-access")).toHaveLength(1);
  expect(find("codex", "github-token")).toEqual([expect.objectContaining({ line: 6 })]);
  expect(find("codex", "mcp-server")).toHaveLength(1);
  expect(find("opencode", "shell-without-prompt")).toHaveLength(1);
  expect(audit.agents.find((agent: { id: string }) => agent.id === "codex").findingCounts).toEqual({ high: 2, warning: 0, info: 1 });

  const human = humanRun.stdout.toString();
  expect(human).toMatch(/security: high \d+ · warning \d+ · info \d+/);
  expect(human).toContain(`${settings}:3`);
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit prints an inert allow glob that embeds a secret with the secret redacted", async () => {
  const state = await fixture();
  await Bun.write(join(state.home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: [`*${LEAK}`] } }, null, 2));
  const jsonRun = cli(state, ["--json"]);
  const humanRun = cli(state, ["--agent", "claude-code"]);
  expect(jsonRun.exitCode).toBe(0);
  expect(humanRun.exitCode).toBe(0);
  for (const run of [jsonRun, humanRun]) expect(run.stdout.toString() + run.stderr.toString()).not.toContain(LEAK);
  const inert = JSON.parse(jsonRun.stdout.toString()).findings.filter((item: { code: string }) => item.code === "inert-allow-glob");
  expect(inert).toEqual([expect.objectContaining({ agent: "claude-code", severity: "info", message: expect.stringContaining("*[REDACTED:github-token]") })]);
  expect(humanRun.stdout.toString()).toContain("*[REDACTED:github-token]");
});

test("audit redacts a secret inside a path on every surface and leaves other paths as they are", async () => {
  const state = await fixture();
  const project = join(state.root, `proj_${LEAK}`);
  await mkdir(join(project, ".git"), { recursive: true });
  await Bun.write(join(project, "CLAUDE.md"), "project rules\n@notes.md\n");
  await Bun.write(join(project, "notes.md"), "notes\n");
  await Bun.write(join(project, ".mcp.json"), "{ not json");
  await Bun.write(join(state.home, ".claude", "CLAUDE.md"), `user rules\n<!-- gentle-ai:persona_${LEAK} -->\nbody\n<!-- /gentle-ai:persona_${LEAK} -->\n`);
  for (const root of [join(state.home, ".claude", "skills"), join(state.home, ".agents", "skills")]) {
    await Bun.write(join(root, `beta_${LEAK}`, "SKILL.md"), "---\nname: beta\ndescription: Beta skill.\n---\nbody\n");
  }
  const leaky = { ...state, project };
  const jsonRun = cli(leaky, ["--json"]);
  const humanRun = cli(leaky, []);
  expect(jsonRun.exitCode).toBe(0);
  expect(humanRun.exitCode).toBe(0);
  for (const run of [jsonRun, humanRun]) expect(run.stdout.toString() + run.stderr.toString()).not.toContain(LEAK);

  const audit = JSON.parse(jsonRun.stdout.toString());
  const shownProject = join(state.root, "proj_[REDACTED:github-token]");
  expect(audit.agents.find((agent: { id: string }) => agent.id === "claude-code").projectRoot).toBe(shownProject);
  expect(audit.entries.find((entry: { agent: string; path: string }) => entry.agent === "claude-code" && entry.path === join(shownProject, "notes.md")).reason).toContain(join(shownProject, "CLAUDE.md"));
  expect(audit.findings.find((item: { code: string }) => item.code === "unparseable").path).toBe(join(shownProject, ".mcp.json"));
  expect(audit.duplicates.flatMap((group: { occurrences: Array<{ path: string }> }) => group.occurrences.map((item) => item.path)))
    .toContain(join(state.home, ".claude", "skills", "beta_[REDACTED:github-token]", "SKILL.md"));
  const userInstructions = audit.entries.find((entry: { agent: string; scope: string; artifactKind: string }) => entry.agent === "claude-code" && entry.scope === "user" && entry.artifactKind === "instructions");
  expect(userInstructions.path).toBe(join(state.home, ".claude", "CLAUDE.md"));
  expect(userInstructions.blocks.map((block: { id?: string }) => block.id)).toContain("gentle-ai:persona_[REDACTED:github-token]");
  expect(humanRun.stdout.toString()).toContain("gentle-ai:persona_[REDACTED:github-token]");
});

test("audit adds a token cost estimate and keeps the previous fields unchanged", async () => {
  const state = await fixture();
  await mkdir(join(state.home, ".claude", "skills", "demo"), { recursive: true });
  const skill = "---\nname: demo\ndescription: Does a demo\n---\n" + "b".repeat(500);
  await Bun.write(join(state.home, ".claude", "skills", "demo", "SKILL.md"), skill);
  await Bun.write(join(state.home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
  const before = await snapshot(state.root);
  const jsonRun = cli(state, ["--json"]);
  const humanRun = cli(state, ["--agent", "claude-code"]);
  expect(jsonRun.exitCode).toBe(0);
  expect(humanRun.exitCode).toBe(0);
  const audit = JSON.parse(jsonRun.stdout.toString());

  expect(audit.tokenEstimate).toMatchObject({ kind: "approximation", bytesPerToken: 3.5 });
  expect(audit.tokenEstimate.source).toStartWith("https://");
  const at = (path: string) => audit.entries.find((entry: { agent: string; path: string }) => entry.agent === "claude-code" && entry.path === path);
  const claudeMd = at(join(state.home, ".claude", "CLAUDE.md"));
  expect(claudeMd.cost).toEqual({ basis: "full_file", sessionStartBytes: 10, sessionStartTokens: 3, onUseBytes: 0, onUseTokens: 0 });
  const skillEntry = at(join(state.home, ".claude", "skills", "demo", "SKILL.md"));
  expect(skillEntry.cost).toEqual({ basis: "name_description", sessionStartBytes: 4 + 11, sessionStartTokens: 5, onUseBytes: skill.length - 15, onUseTokens: Math.ceil((skill.length - 15) / 3.5) });
  expect(at(join(state.home, ".claude", "settings.json")).cost.basis).toBe("not_prompt_text");

  const claude = audit.agents.find((agent: { id: string }) => agent.id === "claude-code");
  expect(claude.cost).toMatchObject({ sessionStartBytes: 99, sessionStartTokens: 29, onUseBytes: skill.length - 15, mcpToolSchemas: "not_measured" });
  expect(claude.cost.byOwner["gentle-ai"]).toEqual({ bytes: 59, tokens: 17 });
  expect(claudeMd).toMatchObject({ status: "loaded", artifactKind: "instructions", scope: "user", present: true, sizeBytes: 10 });
  expect(claudeMd.blocks).toEqual([{ owner: "user", startByte: 0, bytes: 10, startLine: 1, endLine: 1 }]);
  expect(claude.ownership).toMatchObject({ user: 25, "gentle-ai": 59 });
  expect(Object.keys(claude.findingCounts)).toEqual(["high", "warning", "info"]);

  const human = humanRun.stdout.toString();
  expect(human).toContain("cost (estimate, ~3.5 B/token): session start 99 B ≈ 29 tokens");
  expect(human).toContain("MCP tool schemas not measured");
  expect(human).toContain("by owner (≈ tokens, instructions and rules only): user 8");
  expect(human).not.toContain("b".repeat(50));
  expect(await snapshot(state.root)).toEqual(before);
});

const SECTION_BODY = "Run the focused test first, then the whole suite, and report every failure with its output.\n";

async function duplicatesFixture() {
  const state = await fixture();
  const section = `## Rotate ${LEAK} keys\n\n${SECTION_BODY}`;
  await Bun.write(join(state.home, ".claude", "CLAUDE.md"), `user rules\n\n${section}`);
  await Bun.write(join(state.project, "CLAUDE.md"), section);
  await mkdir(join(state.home, ".codex"), { recursive: true });
  await Bun.write(join(state.home, ".codex", "AGENTS.md"), section);
  await Bun.write(join(state.home, ".codex", "config.toml"), `[mcp_servers.mem]\ncommand = "engram"\n`);
  const server = { command: "engram", args: ["mcp", "--token", LEAK] };
  await Bun.write(join(state.home, ".claude.json"), JSON.stringify({ mcpServers: { [`srv-${LEAK}`]: server, mem: server } }, null, 2));
  await Bun.write(join(state.project, ".mcp.json"), JSON.stringify({ mcpServers: { [`srv-${LEAK}`]: { url: "http://localhost:9" } } }, null, 2));
  const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\nbody\n`;
  for (const [dir, name, description] of [
    [join(state.home, ".claude", "skills", "a"), "a", `Trigger: reviewing pull requests, ${LEAK} rotation.`],
    [join(state.home, ".claude", "skills", "b"), "b", "Trigger: reviewing pull requests."],
    [join(state.project, ".claude", "skills", "a"), "a", "Project copy."],
  ]) {
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "SKILL.md"), skill(name, description));
  }
  return state;
}

test("audit reports duplicates per agent and across agents without printing secrets or config", async () => {
  const state = await duplicatesFixture();
  const before = await snapshot(state.root);
  const jsonRun = cli(state, ["--json"]);
  const humanRun = cli(state, []);
  for (const run of [jsonRun, humanRun]) {
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).not.toContain(LEAK.slice(4));
  }
  const audit = JSON.parse(jsonRun.stdout.toString());
  expect(JSON.stringify(audit.duplicates)).not.toContain("--token");
  expect(humanRun.stdout.toString().split("\n").filter((line) => /^\s+(mcp|skill|sections)\s/.test(line)).join("\n")).not.toContain("--token");
  const groups = (agent: string, kind: string, scope = "same-agent") =>
    audit.duplicates.filter((group: { agents: string[]; kind: string; scope: string }) => group.kind === kind && group.scope === scope && group.agents.includes(agent));

  const claudeSections = groups("claude-code", "section");
  expect(claudeSections).toEqual([expect.objectContaining({ repeatedBytes: expect.any(Number), repeatedTokens: expect.any(Number) })]);
  expect(claudeSections[0].occurrences.map((item: { path: string }) => item.path)).toEqual([join(state.home, ".claude", "CLAUDE.md"), join(state.project, "CLAUDE.md")]);
  expect(groups("codex", "section", "across-agents")).toHaveLength(1);
  const claudeMcp = groups("claude-code", "mcp-server");
  expect(claudeMcp.map((group: { rule: string }) => group.rule).sort()).toEqual(["same-name", "same-target"]);
  expect(claudeMcp.find((group: { rule: string }) => group.rule === "same-name").occurrences.map((item: { scope: string }) => item.scope)).toEqual(["user", "project"]);
  expect(groups("codex", "mcp-server", "across-agents")).toEqual([expect.objectContaining({ names: ["mem"] })]);
  const claudeSkills = groups("claude-code", "skill");
  expect(claudeSkills).toEqual(expect.arrayContaining([
    expect.objectContaining({ rule: "same-name", names: ["a"] }),
    expect.objectContaining({ rule: "shared-trigger", names: ["a", "b"], triggers: ["reviewing pull requests"] }),
  ]));
  const claude = audit.agents.find((agent: { id: string }) => agent.id === "claude-code");
  expect(claude.duplicateCounts).toMatchObject({ sections: 1, mcpServers: 2, skills: claudeSkills.length, repeatedBytes: claudeSections[0].repeatedBytes });
  expect(Object.keys(claude.findingCounts)).toEqual(["high", "warning", "info"]);

  const human = humanRun.stdout.toString();
  expect(human).toMatch(/duplicates \(same agent\): sections 1 \(≈\d+ tokens repeated\) · MCP servers 2 · skills \d+/);
  expect(human).toContain("across agents");
  expect(human).toContain('shared trigger "reviewing pull requests"');
  expect(human).toMatch(/mcp\s+"mem" in 2 files across agents: claude-code \S+\.claude\.json:\d+ \(user\) · codex \S+config\.toml:1 \(user\)/);
  expect(human).toMatch(/skill\s+"a" defined 2 times: \S+\/home\/\.claude\/skills\/a\/SKILL\.md · \S+\/proj\/\.claude\/skills\/a\/SKILL\.md/);
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit --agent codex keeps duplicates to that agent", async () => {
  const state = await duplicatesFixture();
  const result = cli(state, ["--agent", "codex", "--json"]);
  expect(result.exitCode).toBe(0);
  const audit = JSON.parse(result.stdout.toString());
  expect(audit.duplicates.every((group: { agents: string[] }) => group.agents.every((agent) => agent === "codex"))).toBe(true);
  expect(audit.agents[0].duplicateCounts).toMatchObject({ acrossAgents: 0 });
});
