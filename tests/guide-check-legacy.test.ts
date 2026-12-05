import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { LEGACY_WITH_UNMANAGED, ok, withCli } from "./legacy-gentlesmith-fixture";

describe("guide --check on legacy Gentlesmith output", () => {
  test("(g) names target add --from-existing when uninstalled, then adopt once registered", () =>
    withCli(LEGACY_WITH_UNMANAGED, { install: false }, async s => {
      const before = ok(s.run(["guide", "--check", "--target", "claude", "--json"])).targets[0];
      expect(before.case).toBe("legacy-gentlesmith");
      expect(before.next.command).toBe("gentlesmith target add --from-existing 'claude'");
      expect(before.next.writes).toContain("not changed");
      expect(before.later).toContain("4 unmanaged line(s)");
      const added = s.run(["target", "add", "--from-existing", "claude"]);
      expect([added.exitCode, added.stderr.toString()]).toEqual([0, ""]);
      const after = ok(s.run(["guide", "--check", "--target", "claude", "--json"])).targets[0];
      expect(after.case).toBe("legacy-gentlesmith");
      expect(after.next.command).toBe("gentlesmith adopt --target 'claude'");
      expect(after.next.writes).toContain("audit");
      expect(await readFile(s.destination, "utf8")).toBe(LEGACY_WITH_UNMANAGED);
    }));
});

