import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const cli = join(repoRoot, "bin", "distribute.ts");

function runCli(args: string[], runtimeHome?: string) {
  return Bun.spawnSync({
    cmd: ["bun", "run", cli, ...args],
    cwd: repoRoot,
    env: runtimeHome
      ? { ...process.env, GENTLESMITH_HOME: runtimeHome }
      : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("pre-launch runtime command surface", () => {
  test("omits the removed root migrate command while retaining canonical commands", () => {
    const result = runCli(["--help"]);

    expect(result.exitCode).toBe(0);
    const output = result.stdout.toString();
    expect(output).not.toContain("gentlesmith migrate");
    expect(output).toContain("gentlesmith target ...");
    expect(output).toContain("gentlesmith v1 preview");
    expect(output).toContain("gentlesmith v1 apply");
    expect(output).toContain("gentlesmith v1 recover");
    expect(output).toContain("gentlesmith coach migrate");
  });

  test("rejects the removed root migrate command", () => {
    const result = runCli(["migrate"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Unknown command: migrate");
  });

  test("keeps the canonical target command available", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-command-surface-"));
    try {
      const result = runCli(["target", "list"], join(root, "runtime"));

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("codex");
      expect(result.stderr.toString()).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps Profile v1 preview routed through the root command", () => {
    const result = runCli(["v1", "preview"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      "Usage: gentlesmith v1 preview --profile <manifest.yaml> --target <installed-target>",
    );
    expect(result.stderr.toString()).not.toContain("Unknown command");
  });
});
