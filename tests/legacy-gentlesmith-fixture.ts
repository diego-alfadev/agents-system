import { createHash } from "node:crypto";
import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createTargetDefinition } from "../src/application/target-registration";

export const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const repo = join(import.meta.dir, "..");
export const START = "<!-- gentle-ai-overlay:gentlesmith -->";
export const END = "<!-- /gentle-ai-overlay:gentlesmith -->";

// Shaped like pre-v1 Gentlesmith output: one region of rendered fragments, then gentle-ai regions.
export const INTERIOR = [
  "",
  "<!-- fragment: persona/core -->",
  "# Persona",
  "",
  "Direct, precise technical assistant.",
  "",
  "<!-- fragment: rules/safety -->",
  "# Safety",
  "",
  "## Ask and wait",
  "",
  "Ask before destructive actions.",
  "",
  "<!-- fragment: rules/commits -->",
  "# Commits",
  "",
  "Conventional commits only.",
  "",
  "",
].join("\n");

export const FOREIGN = [
  "<!-- gentle-ai:engram-protocol -->",
  "Memory body",
  "<!-- /gentle-ai:engram-protocol -->",
  "",
  "<!-- gentle-ai:orchestrator -->",
  "Orchestrator body",
  "<!-- /gentle-ai:orchestrator -->",
  "",
  "<!-- gentle-ai:agent-routing -->",
  "Routing body",
  "<!-- gentle-ai:remote-authorization -->",
  "Remote body",
  "<!-- /gentle-ai:remote-authorization -->",
  "<!-- /gentle-ai:agent-routing -->",
  "",
].join("\n");

export const LEGACY = `${START}\n${INTERIOR}${END}\n\n${FOREIGN}`;
export const UNMANAGED = "Local note one\nLocal note two\n\nLocal note three\nLocal note four\n";
export const LEGACY_WITH_UNMANAGED = `${START}\n${INTERIOR}${END}\n\n${UNMANAGED}\n${FOREIGN}`;
export const AGENTS_SYSTEM = `<!-- agents-system:start profile=jarvis -->\n${INTERIOR}<!-- agents-system:end -->\n\n${FOREIGN}`;

export interface CliOptions { install?: "registered" | false; destination?: string }

export async function cli(destinationBytes: string | null, options: CliOptions = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "adopt-legacy-cli-")));
  const runtime = join(root, "runtime"), home = join(root, "home"), pathDir = join(root, "path");
  const destination = join(home, options.destination ?? ".claude/CLAUDE.md");
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(pathDir);
  if (destinationBytes !== null) await writeFile(destination, destinationBytes);
  if (options.install !== false) {
    await mkdir(join(runtime, "targets"), { recursive: true });
    await createTargetDefinition(runtime, "claude", Buffer.from([
      "agent: claude", "profile: jarvis", `destination: ${JSON.stringify(destination)}`,
      "mode: prepend", "enabled: true", "",
    ].join("\n")));
  }
  const env = { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, PATH: pathDir, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  const run = (args: string[]) => Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), ...args],
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const command = (line: string) => run(line.replace(/^gentlesmith /, "").split(" ").map(arg => arg.replace(/^'|'$/g, "")));
  const draftEntries = async () => existsSync(join(runtime, "drafts")) ? readdir(join(runtime, "drafts")) : [];
  const audits = async () => existsSync(join(runtime, "audit", "ownership-overrides")) ? readdir(join(runtime, "audit", "ownership-overrides")) : [];
  return { root, runtime, home, destination, run, command, draftEntries, audits };
}

export function ok(result: { exitCode: number; stderr: Uint8Array; stdout: Uint8Array }) {
  expect([result.exitCode, Buffer.from(result.stderr).toString()]).toEqual([0, ""]);
  return JSON.parse(Buffer.from(result.stdout).toString());
}

export async function withCli(bytes: string | null, options: CliOptions, body: (s: Awaited<ReturnType<typeof cli>>) => Promise<void>) {
  const s = await cli(bytes, options);
  try { await body(s); } finally { await rm(s.root, { recursive: true, force: true }); }
}

