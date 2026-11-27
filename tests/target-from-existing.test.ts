import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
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

  test("reports when no built-in destination holds Gentlesmith output", () =>
    withCli("# Hand-written\n", { install: false }, async s => {
      const added = s.run(["target", "add", "--from-existing"]);
      expect(added.exitCode).toBe(0);
      expect(added.stdout.toString()).toContain("No built-in target destination holds Gentlesmith output");
      expect(existsSync(join(s.runtime, "targets", "claude.yaml"))).toBe(false);
    }));
});

