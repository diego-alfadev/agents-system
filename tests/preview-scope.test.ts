import { describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTargetDefinition } from "../src/application/target-registration";
import { ok, withCli } from "./legacy-gentlesmith-fixture";

const CLAUDE = "# Claude rules\n\nBe direct.\n";
const CODEX = "# Codex rules\n\nVerify first.\n";

/** Claude and Codex targets on the canonical gentle-ai carrier paths, each with hand-written rules. */
async function twoTargets(s: { home: string; runtime: string }) {
  const codex = join(s.home, ".codex", "AGENTS.md");
  await mkdir(join(s.home, ".codex"), { recursive: true });
  await writeFile(codex, CODEX);
  await createTargetDefinition(s.runtime, "codex", Buffer.from([
    "agent: codex", "profile: jarvis", `destination: ${JSON.stringify(codex)}`, "mode: prepend", "enabled: true", "",
  ].join("\n")));
  return codex;
}

function failure(result: { exitCode: number; stdout?: Uint8Array; stderr?: Uint8Array }): string {
  expect(result.exitCode).not.toBe(0);
  return `${Buffer.from(result.stdout ?? []).toString()}${Buffer.from(result.stderr ?? []).toString()}`;
}

describe("Profile v1 preview scope", () => {
  test("applying one target does not invalidate a pending preview of another", () =>
    withCli(CLAUDE, {}, async s => {
      const codex = await twoTargets(s);
      const claudePreview = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const codexPreview = ok(s.run(["adopt", "--target", "codex", "--json"]));
      expect(ok(s.command(claudePreview.nextActionJson)).status).toBe("applied");
      expect(ok(s.command(codexPreview.nextActionJson)).status).toBe("applied");
      expect(await readFile(s.destination, "utf8")).toContain("Be direct.");
      expect(await readFile(codex, "utf8")).toContain("Verify first.");
    }));

  test("with gentle-ai state claiming the Claude persona, applying Claude keeps the Codex preview valid", () =>
    withCli(CLAUDE, {}, async s => {
      const codex = await twoTargets(s);
      await mkdir(join(s.home, ".gentle-ai"), { recursive: true });
      await writeFile(join(s.home, ".gentle-ai", "state.json"), `${JSON.stringify({ installed_agents: ["claude-code"], persona: "neutral" })}\n`);
      const claudePreview = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const codexPreview = ok(s.run(["adopt", "--target", "codex", "--json"]));
      expect(ok(s.command(claudePreview.nextActionJson)).status).toBe("applied");
      expect(ok(s.command(codexPreview.nextActionJson)).status).toBe("applied");
      expect(await readFile(codex, "utf8")).toContain("Verify first.");
    }));

  test("a change to a target's own destination after its preview still refuses", () =>
    withCli(CLAUDE, {}, async s => {
      await twoTargets(s);
      const claudePreview = ok(s.run(["adopt", "--target", "claude", "--json"]));
      await writeFile(s.destination, `${CLAUDE}Added later.\n`);
      failure(s.command(claudePreview.nextActionJson));
      expect(await readFile(s.destination, "utf8")).toBe(`${CLAUDE}Added later.\n`);
    }));

  test("gentle-ai state governing every carrier still invalidates the preview", () =>
    withCli(CLAUDE, {}, async s => {
      await twoTargets(s);
      const claudePreview = ok(s.run(["adopt", "--target", "claude", "--json"]));
      await mkdir(join(s.home, ".gentle-ai"), { recursive: true });
      await writeFile(join(s.home, ".gentle-ai", "state.json"), `${JSON.stringify({ installed_agents: ["codex"], persona: "neutral" })}\n`);
      expect(failure(s.command(claudePreview.nextActionJson))).toContain("preview hash mismatch");
      expect(await readFile(s.destination, "utf8")).toBe(CLAUDE);
    }));
});
