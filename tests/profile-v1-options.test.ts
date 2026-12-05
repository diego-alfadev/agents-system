import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTargetDefinition } from "../src/application/target-registration";

for (const command of ["preview", "apply", "recover"]) {
  test(`v1 ${command} rejects unknown and duplicate switches before changing resources`, async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-v1-options-"));
    try {
      const runtime = join(root, "runtime"), home = join(root, "home");
      await mkdir(join(runtime, "targets"), { recursive: true });
      await mkdir(home);
      const destination = join(root, "AGENTS.md");
      await writeFile(destination, "Human instructions.\n");
      await createTargetDefinition(runtime, "codex", Buffer.from(`agent: codex\nprofile: old\ndestination: ${JSON.stringify(destination)}\nmode: managed-block\nenabled: true\n`));
      const target = join(runtime, "targets/codex.yaml");
      const before = [await readFile(target), await readFile(destination)];
      const profile = join(import.meta.dir, "fixtures/profile-v1/basic/gentlesmith.profile.yaml");
      const run = (args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/distribute.ts"), "v1", ...args], {
        cwd: root, env: { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(root, "cache"), PATH: "" }, stdout: "pipe", stderr: "pipe",
      });
      const p = run(["preview", "--profile", profile, "--target", "codex", "--json"]);
      const hash = JSON.parse(p.stdout.toString()).previewHash;
      const base = command === "recover" ? [command, "--target", "codex", "--apply", "--json"] : [command, "--profile", profile, "--target", "codex", "--json", ...(command === "apply" ? ["--preview-hash", hash, "--apply"] : [])];
      for (const extra of [["--typo"], ["--json"]]) {
        const result = run([...base, ...extra]);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain("Unknown or ambiguous Profile v1 option");
        expect(await readFile(target)).toEqual(before[0]);
        expect(await readFile(destination)).toEqual(before[1]);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}
