import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith-import-guidance-"));
  const home = join(root, "home");
  const runtime = join(root, "runtime");
  const source = join(root, "AGENTS.md");
  const outDir = join(root, "draft's $(touch PWNED_RC6) ; profile");
  const bin = join(root, "bin");
  const argvLog = join(root, "argv.log");
  await mkdir(home);
  await mkdir(bin);
  await writeFile(source, "# AGENTS.md\n\n## Rules\n\nVerify first.\n");
  await writeFile(join(bin, "gentlesmith"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$GENTLESMITH_RC6_ARGV_LOG"\n');
  await chmod(join(bin, "gentlesmith"), 0o755);
  const env = {
    ...process.env,
    HOME: home,
    GENTLESMITH_HOME: runtime,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GENTLESMITH_RC6_ARGV_LOG: argvLog,
  };
  return { root, source, outDir, argvLog, env };
}

function runImport(state: Awaited<ReturnType<typeof fixture>>, target?: string, json = true) {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "import", "example", "--source", state.source, "--out", state.outDir, ...(target ? ["--target", target] : []), ...(json ? ["--json"] : [])],
    cwd: state.root,
    env: state.env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function expectExactArgv(state: Awaited<ReturnType<typeof fixture>>, command: string, argv: string[]) {
  const result = Bun.spawnSync({ cmd: ["/bin/sh", "-c", command], cwd: state.root, env: state.env, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  expect(await readFile(state.argvLog, "utf8")).toBe(`${argv.join("\n")}\n`);
  expect(existsSync(join(state.root, "PWNED_RC6"))).toBe(false);
}

describe("import next commands", () => {
  test("JSON commands preserve hostile manifest argv and never offer a fake apply", async () => {
    const state = await fixture();
    try {
      const result = runImport(state, "codex");
      expect(result.exitCode).toBe(0);
      const summary = JSON.parse(result.stdout.toString());
      const manifest = join(state.outDir, "gentlesmith.profile.yaml");
      expect(summary.manifest).toBe(manifest);
      const commands = summary.nextCommands;
      await expectExactArgv(state, commands.inspect, ["v1", "inspect", "--profile", manifest]);
      await expectExactArgv(state, commands.render, ["v1", "render", "--profile", manifest, "--target", "codex"]);
      await expectExactArgv(state, commands.exportReview, ["export", "--profile", manifest]);
      await expectExactArgv(state, commands.exportPublic, ["export", "--profile", manifest, "--public"]);
      await expectExactArgv(state, commands.previewTarget, ["v1", "preview", "--profile", manifest, "--target", "codex", "--json"]);
      expect(commands.applyPreview).toBeUndefined();
      expect(JSON.stringify(summary)).not.toContain("<hash-from-preview>");
      expect(summary.nextStep).toContain("nextAction");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("text guidance uses the same safe commands and no shell placeholder", async () => {
    const state = await fixture();
    try {
      const result = runImport(state, "codex", false);
      expect(result.exitCode).toBe(0);
      const output = result.stdout.toString();
      const manifest = join(state.outDir, "gentlesmith.profile.yaml");
      const commandLines = output.split("\n").filter((line) => line.startsWith("  gentlesmith ")).map((line) => line.trim());
      expect(commandLines).toHaveLength(3);
      await expectExactArgv(state, commandLines[0]!, ["v1", "inspect", "--profile", manifest]);
      await expectExactArgv(state, commandLines[1]!, ["export", "--profile", manifest]);
      await expectExactArgv(state, commandLines[2]!, ["v1", "preview", "--profile", manifest, "--target", "codex", "--json"]);
      expect(output).toContain("nextAction");
      expect(output).not.toContain("<hash-from-preview>");
      expect(output).not.toContain("gentlesmith v1 apply");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("target-neutral import does not fabricate a runnable target", async () => {
    const state = await fixture();
    try {
      const result = runImport(state);
      expect(result.exitCode).toBe(0);
      const summary = JSON.parse(result.stdout.toString());
      expect(summary.target).toBeNull();
      expect(summary.nextCommands.render).toBeUndefined();
      expect(summary.nextCommands.previewTarget).toBeUndefined();
      expect(summary.nextCommands.applyPreview).toBeUndefined();
      expect(summary.nextStep).toContain("installed target");
      expect(JSON.stringify(summary)).not.toContain("<target>");
      expect(JSON.stringify(summary)).not.toContain("<installed-target>");

    } finally { await rm(state.root, { recursive: true, force: true }); }

    const textState = await fixture();
    try {
      const text = runImport(textState, undefined, false);
      expect(text.exitCode).toBe(0);
      const output = text.stdout.toString();
      expect(output).toContain("Choose an installed target in managed-block/prepend mode");
      expect(output).not.toContain("--target <");
      expect(output).not.toContain("gentlesmith v1 apply");
      expect(output.split("\n").filter((line) => line.startsWith("  gentlesmith "))).toHaveLength(2);
    } finally { await rm(textState.root, { recursive: true, force: true }); }
  });

  test("--help and -h print usage and never import or write a draft", async () => {
    for (const flag of ["--help", "-h"]) {
      const state = await fixture();
      try {
        const result = Bun.spawnSync({
          cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "import", flag],
          cwd: state.root, env: state.env, stdout: "pipe", stderr: "pipe",
        });
        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString()).toContain("Usage: gentlesmith import");
        expect((await readdir(state.root)).sort()).toEqual(["AGENTS.md", "bin", "home"]);
        expect(existsSync(state.env.GENTLESMITH_HOME!)).toBe(false);
      } finally { await rm(state.root, { recursive: true, force: true }); }
    }
  });

  test("without an explicit name the draft uses a neutral default, not a flag value", async () => {
    const state = await fixture();
    try {
      const result = Bun.spawnSync({
        cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "import", "--source", state.source, "--out", state.outDir, "--dry-run", "--json"],
        cwd: state.root, env: state.env, stdout: "pipe", stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString()).profile).toBe("imported");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });
});
