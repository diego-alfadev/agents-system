import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readStableImportSource } from "../src/adapters/import-source-file";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(generated = true) {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith-import-cli-"));
  roots.push(root);
  const home = join(root, "home");
  const runtime = join(root, "runtime");
  await mkdir(home);
  await mkdir(runtime);
  const source = join(root, "AGENTS.md");
  const content = "## Rules\n\nHuman rules.\n" + (generated
    ? "<!-- gentle-ai-overlay:gentlesmith -->\nManaged.\n<!-- /gentle-ai-overlay:gentlesmith -->\n" : "");
  await writeFile(source, content);
  await chmod(source, 0o640);
  const sha = createHash("sha256").update(content).digest("hex");
  const token = `import-source:${sha.slice(0, 16)}@${sha}`;
  const out = join(root, "draft");
  const run = (args: string[]) => Bun.spawnSync([
    process.execPath, join(import.meta.dir, "../bin/distribute.ts"), ...args,
  ], { cwd: root, env: { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" });
  const importArgs = ["import", "portable", "--source", source, "--out", out];
  const unchanged = async () => {
    expect(await readFile(source, "utf8")).toBe(content);
    expect((await lstat(source)).mode & 0o777).toBe(0o640);
    expect(await readdir(runtime)).toEqual([]);
    expect((await readdir(root)).sort()).toEqual(["AGENTS.md", "home", "runtime"]);
  };
  return { root, home, runtime, source, out, content, token, run, importArgs, unchanged };
}

describe("import override CLI contract", () => {
  test("keeps the CLI entrypoint directly executable", () => {
    const result = Bun.spawnSync([join(import.meta.dir, "../bin/distribute.ts"), "--version"], {
      env: process.env, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe("0.4.0-beta.0");
  });

  test("valid dry-run override writes neither draft nor receipt", async () => {
    const f = await fixture();
    const result = f.run([...f.importArgs, "--ownership-override", f.token,
      "--override-reason", "Reviewed generated source.", "--dry-run", "--json"]);
    expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
    expect(JSON.parse(result.stdout.toString()).wroteFiles).toBe(false);
    await f.unchanged();
  });

  test("missing, duplicate, mismatched and unnecessary overrides fail without a draft or receipt", async () => {
    const f = await fixture();
    for (const flags of [
      ["--ownership-override"],
      ["--ownership-override="],
      ["--override-reason"],
      ["--ownership-override", f.token],
      ["--ownership-override", f.token, "--ownership-override", f.token],
      ["--ownership-override", "wrong@" + "0".repeat(64), "--override-reason", "Reviewed source."],
    ]) {
      const result = f.run([...f.importArgs, ...flags]);
      expect(result.exitCode).not.toBe(0);
      await f.unchanged();
    }
    const safe = await fixture(false);
    const result = safe.run([...safe.importArgs, "--ownership-override", safe.token,
      "--override-reason", "Unnecessary override."]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("does not require one");
    await safe.unchanged();
  });

  test("prints the override token for a source made only of managed blocks", async () => {
    const f = await fixture();
    const content = "<!-- gentle-ai-overlay:gentlesmith -->\nManaged.\n<!-- /gentle-ai-overlay:gentlesmith -->\n";
    await writeFile(f.source, content);
    const sha = createHash("sha256").update(content).digest("hex");
    const result = f.run(f.importArgs);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("Refusing to import generated agent output");
    expect(result.stderr.toString()).toContain(`--ownership-override import-source:${sha.slice(0, 16)}@${sha}`);
  });

  test("imports an unmanaged source through a symlink", async () => {
    const f = await fixture(false);
    const link = join(f.root, "linked-AGENTS.md");
    await symlink(f.source, link);
    const result = f.run(["import", "portable", "--source", link, "--out", f.out, "--dry-run", "--json"]);
    expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
  });

  test("binds the source digest to file bytes, not lossy decoded text", async () => {
    const f = await fixture(false);
    const bytes = Buffer.concat([Buffer.from("## Rules\n\nLegacy "), Buffer.from([0x93]), Buffer.from("quote.\n")]);
    await writeFile(f.source, bytes);
    const { snapshot } = await readStableImportSource(f.source);
    expect(snapshot.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  test("sync and apply reject import-only authority flags before runtime mutation", async () => {
    const f = await fixture();
    for (const command of ["sync", "apply"]) {
      for (const flag of ["--ownership-override=" + f.token, "--override-reason=Reviewed"]) {
        const result = f.run([command, "jarvis", flag]);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain("only import supports an audited override");
        await f.unchanged();
      }
    }
  });
});
