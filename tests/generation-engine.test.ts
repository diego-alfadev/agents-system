import { describe, expect, test } from "bun:test";
import {
  generateAgentProposal,
  probeGenerationEngine,
  type GenerationEngine,
} from "../src/application/generation-engine";
import { runCleanupCoach } from "../src/application/coach-cleanup";
import {
  buildEngineCommand,
  isEngineId,
  parseEngineGeneration,
  parseModelList,
} from "../src/adapters/cli-generation-engine";

describe("generation engine port", () => {
  test("generates a normalized proposal through the application port", async () => {
    const engine: GenerationEngine = {
      id: "codex",
      label: "Fake Codex",
      available: () => true,
      generate: async (prompt) => ({ content: `  Proposal for: ${prompt}  ` }),
    };

    await expect(generateAgentProposal("clean this harness", engine)).resolves.toEqual({
      engine: "codex",
      content: "Proposal for: clean this harness",
      metrics: {
        durationMs: expect.any(Number),
      },
    });
  });

  test("refuses unavailable and empty engines", async () => {
    const unavailable: GenerationEngine = {
      id: "claude",
      label: "Fake Claude",
      available: () => false,
      generate: async () => ({ content: "unused" }),
    };
    const empty: GenerationEngine = {
      id: "gemini",
      label: "Fake Gemini",
      available: () => true,
      generate: async () => ({ content: "  " }),
    };

    await expect(generateAgentProposal("prompt", unavailable)).rejects.toThrow("not available on PATH");
    await expect(generateAgentProposal("prompt", empty)).rejects.toThrow("returned an empty proposal");
  });

  test("runs the cleanup case through an injected engine without writes", async () => {
    const prompts: string[] = [];
    const engine: GenerationEngine = {
      id: "opencode",
      label: "Fake OpenCode",
      available: () => true,
      generate: async (prompt) => {
        prompts.push(prompt);
        return { content: "Keep Codex as a starter source, then compare Gemini rules." };
      },
    };

    const result = await runCleanupCoach({
      cwd: "/workspace",
      homeDir: "/home/user",
      candidates: [],
      capabilities: [],
      warnings: [],
      nextAction: {
        kind: "browse-manual",
        command: "gentlesmith browse",
        note: "Choose a source manually.",
      },
    }, engine);

    expect(result.proposal).toEqual({
      engine: "opencode",
      content: "Keep Codex as a starter source, then compare Gemini rules.",
      metrics: {
        durationMs: expect.any(Number),
      },
    });
    expect(prompts[0]).toContain("Act as a Gentlesmith profile architect.");
    expect(prompts[0]).toContain("Operate in read-only proposal mode.");
  });

  test("probes real model access with a tiny marker response", async () => {
    const prompts: string[] = [];
    const engine: GenerationEngine = {
      id: "opencode",
      label: "Fake OpenCode",
      available: () => true,
      generate: async (prompt) => {
        prompts.push(prompt);
        return { content: "GENTLESMITH_PROBE_OK" };
      },
    };

    await expect(probeGenerationEngine(engine, { model: "test-model" })).resolves.toMatchObject({
      engine: "opencode",
      model: "test-model",
      routable: true,
    });
    expect(prompts).toEqual(["Reply with exactly GENTLESMITH_PROBE_OK."]);
  });

  test("rejects unavailable or non-compliant model probes", async () => {
    const unavailable: GenerationEngine = {
      id: "claude",
      label: "Fake Claude",
      available: () => false,
      generate: async () => ({ content: "unused" }),
    };
    const wrongModel: GenerationEngine = {
      id: "codex",
      label: "Fake Codex",
      available: () => true,
      generate: async () => ({ content: "hello" }),
    };

    await expect(probeGenerationEngine(unavailable, { model: "test" }))
      .rejects.toThrow("not available on PATH");
    await expect(probeGenerationEngine(wrongModel, { model: "test" }))
      .rejects.toThrow("did not return the verification marker");
  });
});

describe("CLI generation engine adapters", () => {
  test("builds argv without shell interpolation", () => {
    expect(buildEngineCommand("codex", "audit me")).toEqual({
      command: "codex",
      args: ["exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", "audit me"],
    });
    expect(buildEngineCommand("claude", "audit me")).toEqual({
      command: "claude",
      args: ["--permission-mode", "plan", "--no-session-persistence", "--print", "-p", "audit me"],
    });
    expect(buildEngineCommand("gemini", "audit me")).toEqual({
      command: "gemini",
      args: ["--approval-mode", "plan", "-p", "audit me"],
    });
    expect(buildEngineCommand("opencode", "audit me")).toEqual({
      command: "opencode",
      args: ["run", "--format", "json", "audit me"],
    });
    expect(buildEngineCommand("codex", "audit me", { model: "gpt-5.4-mini" })).toEqual({
      command: "codex",
      args: [
        "exec",
        "--sandbox",
        "read-only",
        "--ephemeral",
        "--skip-git-repo-check",
        "--model",
        "gpt-5.4-mini",
        "audit me",
      ],
    });
  });

  test("validates supported engine ids", () => {
    expect(isEngineId("codex")).toBe(true);
    expect(isEngineId("unknown")).toBe(false);
  });

  test("parses discoverable OpenCode models without duplicates or noise", () => {
    expect(parseModelList("opencode", [
      "opencode/big-pickle",
      "opencode/gpt-5.4-mini",
      "opencode/big-pickle",
      "",
    ].join("\n"))).toEqual([
      "opencode/big-pickle",
      "opencode/gpt-5.4-mini",
    ]);
    expect(parseModelList("codex", "gpt-5.4-mini")).toEqual([]);
  });

  test("parses OpenCode JSONL content and real token usage", () => {
    const output = [
      JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
      JSON.stringify({
        type: "tool_use",
        part: { type: "tool", tool: "read", state: { status: "completed", input: { path: "/secret" } } },
      }),
      JSON.stringify({
        type: "reasoning",
        part: { type: "reasoning", text: "private chain of thought" },
      }),
      JSON.stringify({ type: "text", part: { type: "text", text: "Assessment complete." } }),
      JSON.stringify({
        type: "step_finish",
        part: {
          type: "step-finish",
          tokens: { input: 1200, output: 300, total: 1500 },
        },
      }),
    ].join("\n");

    expect(parseEngineGeneration("opencode", output)).toEqual({
      content: "Assessment complete.",
      usage: {
        inputTokens: 1200,
        outputTokens: 300,
        totalTokens: 1500,
      },
      activity: [
        { type: "step", status: "started" },
        { type: "tool", name: "read", status: "completed" },
        { type: "reasoning", status: "observed" },
        { type: "step", status: "completed" },
      ],
    });
    expect(JSON.stringify(parseEngineGeneration("opencode", output))).not.toContain("/secret");
    expect(JSON.stringify(parseEngineGeneration("opencode", output))).not.toContain("private chain");
  });

  test("surfaces OpenCode error events even when the CLI exits successfully", () => {
    const output = JSON.stringify({
      type: "error",
      error: {
        name: "APIError",
        data: {
          message: "No payment method configured.",
          statusCode: 401,
          responseBody: "private provider response",
        },
      },
    });

    expect(() => parseEngineGeneration("opencode", output))
      .toThrow("OpenCode APIError (401): No payment method configured.");
    try {
      parseEngineGeneration("opencode", output);
    } catch (error) {
      expect(String(error)).not.toContain("private provider response");
    }
  });
});
