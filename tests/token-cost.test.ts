import { describe, expect, test } from "bun:test";
import { agentCost, BYTES_PER_TOKEN, entryCost, estimateTokens, frontmatterEagerBytes, TOKEN_ESTIMATE } from "../src/domain/token-cost";

const base = { artifactKind: "instructions", loadTiming: "eager", status: "loaded", sizeBytes: 700 } as const;

describe("token estimate method", () => {
  test("is a labelled approximation with a cited ratio, no tokenizer", () => {
    expect(TOKEN_ESTIMATE.kind).toBe("approximation");
    expect(TOKEN_ESTIMATE.bytesPerToken).toBe(BYTES_PER_TOKEN);
    expect(TOKEN_ESTIMATE.source).toMatch(/^https:\/\/platform\.claude\.com\//);
    expect(estimateTokens(700)).toBe(Math.ceil(700 / BYTES_PER_TOKEN));
    expect(estimateTokens(0)).toBe(0);
  });
});

describe("entryCost", () => {
  test("eager loaded file counts its bytes", () => {
    expect(entryCost(base)).toEqual({ basis: "full_file", sessionStartBytes: 700, sessionStartTokens: estimateTokens(700), onUseBytes: 0, onUseTokens: 0 });
  });

  test("truncated file counts only loadedBytes", () => {
    const cost = entryCost({ ...base, status: "truncated", sizeBytes: 40000, loadedBytes: 1400 });
    expect(cost).toMatchObject({ basis: "capped", sessionStartBytes: 1400, sessionStartTokens: estimateTokens(1400) });
  });

  test("skill counts name and description eagerly and the body as on-use cost", () => {
    const cost = entryCost({ artifactKind: "skill", loadTiming: "metadata_eager_body_lazy", status: "loaded", sizeBytes: 1000 }, 120);
    expect(cost).toEqual({ basis: "name_description", sessionStartBytes: 120, sessionStartTokens: estimateTokens(120), onUseBytes: 880, onUseTokens: estimateTokens(880) });
  });

  test.each(["lazy", "skipped", "not_present"] as const)("%s entries cost nothing at session start", (status) => {
    const cost = entryCost({ ...base, status, loadTiming: status === "lazy" ? "lazy_on_file_access" : "eager" });
    expect(cost).toMatchObject({ basis: "not_loaded", sessionStartBytes: 0, sessionStartTokens: 0, onUseBytes: 0, onUseTokens: 0 });
  });

  test.each(["settings", "mcp"] as const)("%s files are not prompt text", (artifactKind) => {
    expect(entryCost({ ...base, artifactKind })).toEqual({ basis: "not_prompt_text", sessionStartBytes: 0, sessionStartTokens: 0, onUseBytes: 0, onUseTokens: 0 });
  });
});

describe("frontmatterEagerBytes", () => {
  test("counts name and description values only, including folded descriptions", () => {
    const text = "---\nname: pdf\ndescription: >\n  Read PDFs\n  and merge them\nallowed-tools: Bash\n---\nbody body body\n";
    expect(frontmatterEagerBytes(text)).toBe(Buffer.byteLength("pdf") + Buffer.byteLength("Read PDFs and merge them"));
  });

  test("is zero without frontmatter or on invalid YAML", () => {
    expect(frontmatterEagerBytes("no frontmatter")).toBe(0);
    expect(frontmatterEagerBytes("---\nname: [unclosed\n---\n")).toBe(0);
  });
});

describe("agentCost", () => {
  test("sums entries, converts per-owner bytes and reports MCP tool schemas as not measured", () => {
    const costs = [
      entryCost(base),
      entryCost({ artifactKind: "skill", loadTiming: "metadata_eager_body_lazy", status: "loaded", sizeBytes: 500 }, 50),
      entryCost({ ...base, artifactKind: "mcp" }),
    ];
    const summary = agentCost(costs, { user: 100, gentlesmith: 600, "gentle-ai": 0, synaptic: 0, unknown: 0 });
    expect(summary.sessionStartBytes).toBe(750);
    expect(summary.sessionStartTokens).toBe(estimateTokens(750));
    expect(summary.onUseBytes).toBe(450);
    expect(summary.onUseTokens).toBe(estimateTokens(450));
    expect(summary.byOwner.gentlesmith).toEqual({ bytes: 600, tokens: estimateTokens(600) });
    expect(summary.byOwner.synaptic).toEqual({ bytes: 0, tokens: 0 });
    expect(summary.mcpToolSchemas).toBe("not_measured");
  });
});
