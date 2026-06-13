import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

describe("engine profile CLI", () => {
  test("configures and reports an explicit assistant without touching project files", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-engine-cli-"));
    const home = join(root, "home");
    const fakeBin = join(root, "bin");
    const runtime = join(home, ".gentlesmith");
    try {
      await mkdir(fakeBin, { recursive: true });
      const fakeCodex = join(fakeBin, "codex");
      await Bun.write(fakeCodex, "#!/bin/sh\nexit 0\n");
      await chmod(fakeCodex, 0o755);
      const env = {
        ...process.env,
        HOME: home,
        GENTLESMITH_HOME: runtime,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      };
      const configure = Bun.spawnSync({
        cmd: [
          "bun",
          "run",
          join(import.meta.dir, "..", "bin", "distribute.ts"),
          "engine",
          "configure",
          "--engine",
          "codex",
          "--model",
          "gpt-test",
          "--posture",
          "economical",
        ],
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(configure.exitCode).toBe(0);
      expect(configure.stdout.toString()).toContain("low-confidence");

      const stored = parseYaml(await readFile(join(runtime, "engine.yaml"), "utf8"));
      expect(stored).toMatchObject({
        engine: "codex",
        model: "gpt-test",
        posture: "economical",
        risk: "low-confidence",
      });

      const status = Bun.spawnSync({
        cmd: [
          "bun",
          "run",
          join(import.meta.dir, "..", "bin", "distribute.ts"),
          "engine",
          "status",
        ],
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(status.exitCode).toBe(0);
      expect(status.stdout.toString()).toContain("gpt-test");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
