import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkAdoptionTarget } from "../src/application/adopt-existing";
import { resolveRuntimePaths } from "../bin/runtime";
import { LEGACY, ok, withCli } from "./legacy-gentlesmith-fixture";

describe("target add --from-existing", () => {
  test("(f) registers the built-in target whose destination holds Gentlesmith output, so adopt preconditions pass", () =>
    withCli(LEGACY, { install: false }, async s => {
      await writeFile(join(s.home, "unrelated.md"), "x");
      const added = s.run(["target", "add", "--from-existing"]);
      expect([added.exitCode, added.stderr.toString()]).toEqual([0, ""]);
      expect(added.stdout.toString()).toContain("Installed target: claude");
      expect(existsSync(join(s.runtime, "targets", "codex.yaml"))).toBe(false);
      const saved = { HOME: process.env.HOME, GENTLESMITH_HOME: process.env.GENTLESMITH_HOME };
      process.env.HOME = s.home; process.env.GENTLESMITH_HOME = s.runtime;
      try {
        const check = await checkAdoptionTarget(resolveRuntimePaths(), "claude");
        expect(check.ok).toBe(true);
      } finally {
        for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value;
      }
      const again = s.run(["target", "add", "--from-existing"]);
      expect(again.exitCode).toBe(0);
      expect(again.stdout.toString()).toContain("Target already installed: claude");
      expect(ok(s.run(["adopt", "--target", "claude", "--json"])).conflicts).toEqual([]);
    }));

  test("surfaces a destination that exists but cannot be read, with its path and errno, and still installs readable ones", () =>
    withCli(LEGACY, { install: false }, async s => {
      const loop = join(s.home, ".codex", "agents.md");
      await mkdir(join(s.home, ".codex"));
      await symlink(loop, loop);
      const added = s.run(["target", "add", "--from-existing"]);
      expect(added.exitCode).not.toBe(0);
      expect(added.stdout.toString()).toContain("Installed target: claude");
      expect(added.stderr.toString()).toContain(`codex: cannot read ${loop} (ELOOP)`);
      expect(existsSync(join(s.runtime, "targets", "codex.yaml"))).toBe(false);

      const only = s.run(["target", "add", "--from-existing", "claude"]);
      expect([only.exitCode, only.stderr.toString()]).toEqual([0, ""]);
    }));

  test("an unreadable destination is not reported as holding no output", () =>
    withCli(LEGACY, { install: false }, async s => {
      await chmod(s.destination, 0o000);
      try {
        const added = s.run(["target", "add", "--from-existing", "claude"]);
        expect(added.exitCode).not.toBe(0);
        expect(added.stderr.toString()).toContain(`claude: cannot read ${s.destination} (EACCES)`);
        expect(added.stdout.toString()).not.toContain("holds no Gentlesmith output");
        expect(existsSync(join(s.runtime, "targets", "claude.yaml"))).toBe(false);
      } finally { await chmod(s.destination, 0o644); }
    }));

  test("an unknown template name exits non-zero and lists the known ones", () =>
    withCli(LEGACY, { install: false }, async s => {
      const added = s.run(["target", "add", "--from-existing", "claud"]);
      expect(added.exitCode).not.toBe(0);
      expect(added.stderr.toString()).toMatch(/unknown template claud; known: .*\bclaude\b/);
      expect(existsSync(join(s.runtime, "targets", "claude.yaml"))).toBe(false);
    }));

  test("reports when no built-in destination holds Gentlesmith output", () =>
    withCli("# Hand-written\n", { install: false }, async s => {
      const added = s.run(["target", "add", "--from-existing"]);
      expect(added.exitCode).toBe(0);
      expect(added.stdout.toString()).toContain("No built-in target destination holds Gentlesmith output");
      expect(existsSync(join(s.runtime, "targets", "claude.yaml"))).toBe(false);
    }));
});

