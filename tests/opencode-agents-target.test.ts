import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { END, INTERIOR, START, ok, sha256, withCli } from "./legacy-gentlesmith-fixture";

const repo = join(import.meta.dir, "..");
// Shaped like a real ~/.config/opencode/AGENTS.md: an earlier Gentlesmith region, then gentle-ai regions.
const GENTLE_AI = [
  "<!-- gentle-ai:engram-protocol -->",
  "## Engram Persistent Memory",
  "",
  "Memory body",
  "<!-- /gentle-ai:engram-protocol -->",
  "",
  "<!-- gentle-ai:persona -->",
  "## Persona",
  "",
  "Persona body",
  "<!-- /gentle-ai:persona -->",
  "",
].join("\n");
const LEGACY = `${START}\n${INTERIOR}${END}\n\n${GENTLE_AI}`;
const HAND_WRITTEN = `# OpenCode rules\n\nBe direct.\n\n${GENTLE_AI}`;

const withOpenCode = (bytes: string, body: Parameters<typeof withCli>[2]) =>
  withCli(bytes, { install: false, destination: ".config/opencode/AGENTS.md" }, body);

describe("opencode-agents built-in target (~/.config/opencode/AGENTS.md)", () => {
  test("legacy output: from-existing, adopt, byte-identical apply and undo", () =>
    withOpenCode(LEGACY, async s => {
      const before = ok(s.run(["guide", "--check", "--target", "opencode-agents", "--json"])).targets[0];
      expect([before.case, before.path]).toEqual(["legacy-gentlesmith", s.destination]);
      expect(before.next.command).toBe("gentlesmith target add --from-existing 'opencode-agents'");
      const added = s.run(["target", "add", "--from-existing", "opencode-agents"]);
      expect([added.exitCode, added.stderr.toString()]).toEqual([0, ""]);
      expect(added.stdout.toString()).toContain(`opencode-agents → ${s.destination}`);
      const after = ok(s.run(["guide", "--check", "--target", "opencode-agents", "--json"])).targets[0];
      expect(after.next.command).toBe("gentlesmith adopt --target 'opencode-agents'");

      const adopted = ok(s.run(["adopt", "--target", "opencode-agents", "--json"]));
      expect(adopted.conflicts).toEqual([]);
      expect(adopted.adoption.foreignRegions).toBe(2);
      const applied = ok(s.command(adopted.nextActionJson));
      expect(applied.status).toBe("applied");
      expect(sha256(await readFile(s.destination))).toBe(sha256(LEGACY));
      const undo = ok(s.command(applied.undoPreviewAction));
      expect(ok(s.command(undo.nextActionJson)).status).toBe("undone");
      expect(sha256(await readFile(s.destination))).toBe(sha256(LEGACY));
    }));

  test("hand-written rules: adopt wraps them in place and undo restores the original", () =>
    withOpenCode(HAND_WRITTEN, async s => {
      expect(s.run(["target", "add", "opencode-agents"]).exitCode).toBe(0);
      const check = ok(s.run(["guide", "--check", "--target", "opencode-agents", "--json"])).targets[0];
      expect(check.case).toBe("hand-written");
      const adopted = ok(s.run(["adopt", "--target", "opencode-agents", "--json"]));
      expect(adopted.conflicts).toEqual([]);
      const applied = ok(s.command(adopted.nextActionJson));
      expect(applied.status).toBe("applied");
      const written = await readFile(s.destination, "utf8");
      expect(written).toContain("Be direct.");
      expect(written.endsWith(GENTLE_AI)).toBe(true);
      const undo = ok(s.command(applied.undoPreviewAction));
      expect(ok(s.command(undo.nextActionJson)).status).toBe("undone");
      expect(await readFile(s.destination, "utf8")).toBe(HAND_WRITTEN);
    }));

  test("the opencode-agent template stays the opencode.json target", async () => {
    expect(await readFile(join(repo, "targets", "opencode.yaml"), "utf8")).toContain("mode: opencode-agent");
    const manifest = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
    expect(manifest.files).toContain("targets/opencode-agents.yaml");
  });
});
