import { describe, expect, test } from "bun:test";
import { parseImportArgs } from "../bin/import";

describe("import argument parsing", () => {
  test("every value flag consumes its value, so it is never taken as the profile name", () => {
    expect(parseImportArgs(["--from-agents", "AGENTS.md", "--out", "draft", "--target", "codex", "--dry-run"])).toMatchObject({
      name: undefined, source: "AGENTS.md", out: "draft", target: "codex", dryRun: true,
    });
    expect(parseImportArgs(["--dry-run", "mine", "--source", "AGENTS.md"])).toMatchObject({ name: "mine", source: "AGENTS.md" });
    expect(parseImportArgs(["--name", "named", "positional"]).name).toBe("named");
  });

  test("value flags accept the --flag=value form", () => {
    expect(parseImportArgs(["--source=AGENTS.md", "--out=draft", "--name=mine", "--target=codex"])).toMatchObject({
      name: "mine", source: "AGENTS.md", out: "draft", target: "codex",
    });
    expect(parseImportArgs(["--ownership-override=claim@abc", "--override-reason", "why"])).toMatchObject({
      ownershipOverride: "claim@abc", overrideReason: "why",
    });
  });

  test("a value flag without a value or given twice is an error", () => {
    expect(() => parseImportArgs(["--out", "--json"])).toThrow("--out requires a value.");
    expect(() => parseImportArgs(["--source"])).toThrow("--source requires a value.");
    expect(() => parseImportArgs(["--target", "a", "--target=b"])).toThrow("--target must be supplied only once.");
    expect(() => parseImportArgs(["--override-reason", "a", "--override-reason", "b"])).toThrow("--override-reason must be supplied only once.");
  });
});
