import { describe, expect, test } from "bun:test";
import { generateAgentProposal, type GenerationEngine } from "../src/application/generation-engine";

function recordingEngine(prompts: string[]): GenerationEngine {
  return {
    id: "claude",
    label: "Fake Claude",
    available: () => true,
    generate: async (prompt) => {
      prompts.push(prompt);
      return { content: "ok" };
    },
  };
}

describe("engine prompt redaction", () => {
  test("sends a redacted prompt and discloses the redaction counts", async () => {
    const prompts: string[] = [];
    const prompt = [
      "Evidence:",
      JSON.stringify({ path: "/home/dev/.claude/CLAUDE.md" }),
      "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "SAFE_TOKEN=$GITHUB_TOKEN",
    ].join("\n");

    const proposal = await generateAgentProposal(prompt, recordingEngine(prompts), { homeDir: "/home/dev" });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(prompts[0]).not.toContain("/home/dev");
    expect(prompts[0]).toContain('"~/.claude/CLAUDE.md"');
    expect(prompts[0]).toContain("SAFE_TOKEN=$GITHUB_TOKEN");
    expect(proposal.redactions).toEqual({ secrets: { "inline-assignment": 1 }, homePaths: 1 });
  });

  test("omits redactions when nothing was filtered", async () => {
    const prompts: string[] = [];
    const proposal = await generateAgentProposal("clean this harness", recordingEngine(prompts), { homeDir: "/home/dev" });
    expect(prompts).toEqual(["clean this harness"]);
    expect(proposal.redactions).toBeUndefined();
  });
});
