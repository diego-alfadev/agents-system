import { afterEach, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTargetDefinition } from "../src/application/target-registration";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

test("target add reports a registered definition that changed instead of aborting", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-target-drift-")));
  roots.push(root);
  const home = join(root, "home"), runtime = join(root, "runtime");
  await mkdir(home);
  await mkdir(join(runtime, "targets"), { recursive: true });
  await createTargetDefinition(runtime, "codex", Buffer.from(
    `agent: codex\nprofile: old\ndestination: ${JSON.stringify(join(home, ".codex", "AGENTS.md"))}\nmode: managed-block\nenabled: true\n`));
  await appendFile(join(runtime, "targets", "codex.yaml"), "# edited by hand\n");

  const result = Bun.spawnSync({
    cmd: [process.execPath, "run", join(import.meta.dir, "..", "bin", "distribute.ts"), "target", "add", "codex"],
    env: { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe",
  });
  expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
  expect(result.stdout.toString()).toContain("Target already installed: codex");
  expect(result.stdout.toString()).toContain("Registration could not be verified");
});
