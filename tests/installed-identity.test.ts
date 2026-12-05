import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");
const entrypoint = join(repo, "bin/distribute.ts");

async function isolated(args: string[]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-identity-test-")));
  const home = join(root, "home");
  const runtime = join(root, "absent-runtime");
  await mkdir(home);
  try {
    const result = Bun.spawnSync({
      cmd: [process.execPath, "run", entrypoint, ...args],
      cwd: root,
      env: { HOME: home, GENTLESMITH_HOME: runtime, PATH: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "" },
      stdout: "pipe", stderr: "pipe",
    });
    expect(existsSync(runtime)).toBe(false);
    expect(await readdir(home)).toEqual([]);
    expect(await readdir(root)).toEqual(["home"]);
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("installed identity on the existing version route", () => {
  test.each(["--version", "version", "-v"])("preserves plain %s output", async (alias) => {
    const pkg = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
    const result = await isolated([alias]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString()).toBe(`${pkg.version}\n`);
  });

  test.each(["--version", "version", "-v"])("reports package-relative identity for %s --json", async (alias) => {
    const pkg = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
    const result = await isolated([alias, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toEqual({
      name: pkg.name,
      version: pkg.version,
      packageRoot: await realpath(repo),
      entrypoint: await realpath(entrypoint),
      entrypointSha256: createHash("sha256").update(await readFile(entrypoint)).digest("hex"),
      sourceRevision: "unknown",
    });
  });

  test("does not interpret --json alone as a browse or initialization request", async () => {
    const result = await isolated(["--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Unknown command: --json");
  });
});
