import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const entry = join(import.meta.dir, "../bin/distribute.ts");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith recovery ;$' -"));
  roots.push(root);
  const runtime = join(root, "runtime");
  const home = join(root, "home");
  const harness = join(home, ".codex/AGENTS.md");
  await mkdir(join(home, ".codex"), { recursive: true });
  await writeFile(harness, "Existing private instructions.\r\n");
  await chmod(harness, 0o640);
  const env = { ...process.env, HOME: home, GENTLESMITH_HOME: runtime,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(root, "cache"), PATH: "", NO_COLOR: "1" };
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, entry, ...args],
    { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const failCreation = async (...args: string[]) => {
    const script = join(root, "fail-registration.ts");
    await writeFile(script, `import { mock } from "bun:test";
import * as fs from "node:fs/promises";
const originalOpen = fs.open;
mock.module("node:fs/promises", () => ({ ...fs, open: async (...args) => {
  if (String(args[0]).includes("/records/.registration-")) {
    throw Object.assign(new Error("Injected registration persistence failure"), { code: "EIO" });
  }
  return originalOpen(...args);
}}));
process.argv = [process.execPath, ${JSON.stringify(entry)}, ...${JSON.stringify(args)}];
await import(${JSON.stringify(entry)});
`);
    return Bun.spawnSync([process.execPath, script], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  };
  const recordMissing = (name: string) => lstat(join(runtime, ".target-authority/records", `${name}.json`))
    .then(() => false, () => true);
  const unchangedHarness = async () => {
    expect(await readFile(harness, "utf8")).toBe("Existing private instructions.\r\n");
    expect((await lstat(harness)).mode & 0o777).toBe(0o640);
  };
  return { root, runtime, home, env, run, failCreation, recordMissing, unchangedHarness };
}

describe("target creation recovery guidance", () => {
  test("failed add and retry expose a shell-safe review action without automatic adoption", async () => {
    const f = await fixture();
    const failed = await f.failCreation("target", "add", "codex");
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr.toString()).toContain("Injected registration persistence failure");
    expect(failed.stderr.toString()).toContain("Review registration:");
    const target = join(f.runtime, "targets/codex.yaml");
    const before = await readFile(target);
    const mode = (await lstat(target)).mode & 0o777;
    expect(await f.recordMissing("codex")).toBe(true);

    const retried = f.run("target", "add", "codex");
    expect([retried.exitCode, retried.stderr.toString()]).toEqual([0, ""]);
    expect(retried.stdout.toString()).toContain("not registered");
    const action = retried.stdout.toString().match(/Review registration: (.+)/)?.[1];
    expect(action).toBe(`GENTLESMITH_HOME=${quote(f.runtime)} gentlesmith target adopt 'codex'`);
    expect(await f.recordMissing("codex")).toBe(true);
    expect(await readFile(target)).toEqual(before);
    expect((await lstat(target)).mode & 0o777).toBe(mode);

    const shim = join(f.root, "shim");
    await mkdir(shim);
    await writeFile(join(shim, "gentlesmith"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(entry)} "$@"\n`);
    await chmod(join(shim, "gentlesmith"), 0o755);
    const preview = Bun.spawnSync(["/bin/sh", "-c", action!], {
      cwd: f.root, env: { ...f.env, PATH: shim }, stdout: "pipe", stderr: "pipe",
    });
    expect([preview.exitCode, preview.stderr.toString()]).toEqual([0, ""]);
    expect(await f.recordMissing("codex")).toBe(true);
    const hash = preview.stdout.toString().match(/Preview SHA-256: ([a-f0-9]{64})/)?.[1];
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    const adopted = f.run("target", "adopt", "codex", "--confirm-preview-hash", hash!, "--apply");
    expect([adopted.exitCode, adopted.stderr.toString()]).toEqual([0, ""]);
    expect(await f.recordMissing("codex")).toBe(false);
    expect(await readFile(target)).toEqual(before);
    expect((await lstat(target)).mode & 0o777).toBe(mode);
    await f.unchangedHarness();
  });

  test("init reports preserved unregistered targets after an interrupted creation", async () => {
    const f = await fixture();
    const failed = await f.failCreation("init");
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr.toString()).toContain("Review registration:");
    const names = (await readdir(join(f.runtime, "targets"))).filter(name => name.endsWith(".yaml"));
    expect(names).toHaveLength(1);
    const name = names[0]!.slice(0, -5);
    const target = join(f.runtime, "targets", names[0]!);
    const before = await readFile(target);
    const mode = (await lstat(target)).mode & 0o777;
    const retried = f.run("init");
    expect([retried.exitCode, retried.stderr.toString()]).toEqual([0, ""]);
    expect(retried.stdout.toString()).toContain("Preserved targets requiring registration:");
    expect(retried.stdout.toString()).toContain(`GENTLESMITH_HOME=${quote(f.runtime)} gentlesmith target adopt ${quote(name)}`);
    expect(await f.recordMissing(name)).toBe(true);
    expect(await readFile(target)).toEqual(before);
    expect((await lstat(target)).mode & 0o777).toBe(mode);
    await f.unchangedHarness();
  });

  test("registered add and init retries keep their existing happy-path output", async () => {
    const f = await fixture();
    const created = f.run("target", "add", "codex");
    expect([created.exitCode, created.stderr.toString()]).toEqual([0, ""]);
    const retried = f.run("target", "add", "codex");
    expect([retried.exitCode, retried.stdout.toString(), retried.stderr.toString()])
      .toEqual([0, "Target already installed: codex\n", ""]);
    const initialized = f.run("init");
    expect([initialized.exitCode, initialized.stderr.toString()]).toEqual([0, ""]);
    expect(initialized.stdout.toString()).not.toContain("requiring registration");
    expect(await f.recordMissing("codex")).toBe(false);
    await f.unchangedHarness();
  });
});
