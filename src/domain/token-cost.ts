import { parse as parseYAML } from "yaml";
import { BLOCK_OWNERS, type BlockOwner } from "./block-ownership";
import type { LoadMapEntry } from "./load-rules";

/**
 * Anthropic's glossary states a token is approximately 3.5 English characters on models before
 * Claude 4.7; newer models produce about 30 percent more tokens for the same text.
 * https://platform.claude.com/docs/en/about-claude/glossary (checked 2026-12-08)
 * One ratio is applied to every agent, so this is an order-of-magnitude figure, never a count.
 */
export const BYTES_PER_TOKEN = 3.5;

export const TOKEN_ESTIMATE = {
  kind: "approximation",
  bytesPerToken: BYTES_PER_TOKEN,
  source: "https://platform.claude.com/docs/en/about-claude/glossary",
  note: "bytes / 3.5; models from Claude 4.7 on use about 30% more tokens and other agents' tokenizers differ; use token counting for exact numbers",
} as const;

export type CostBasis = "full_file" | "capped" | "name_description" | "not_prompt_text" | "not_loaded";

export interface EntryCost {
  basis: CostBasis;
  sessionStartBytes: number;
  sessionStartTokens: number;
  onUseBytes: number;
  onUseTokens: number;
}

export interface AgentCost {
  sessionStartBytes: number;
  sessionStartTokens: number;
  onUseBytes: number;
  onUseTokens: number;
  /** Loaded instruction and rule bytes only; skill metadata and settings are not attributed to owners. */
  byOwner: Record<BlockOwner, { bytes: number; tokens: number }>;
  /** Tool schemas of connected MCP servers are real context cost that a file audit cannot see. */
  mcpToolSchemas: "not_measured";
}

type CostInput = Pick<LoadMapEntry, "artifactKind" | "loadTiming" | "status" | "sizeBytes" | "loadedBytes">;

export function estimateTokens(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

function cost(basis: CostBasis, sessionStartBytes: number, onUseBytes = 0): EntryCost {
  return { basis, sessionStartBytes, sessionStartTokens: estimateTokens(sessionStartBytes), onUseBytes, onUseTokens: estimateTokens(onUseBytes) };
}

export function entryCost(entry: CostInput, metadataBytes = 0): EntryCost {
  if (entry.artifactKind === "settings" || entry.artifactKind === "mcp") return cost("not_prompt_text", 0);
  const size = entry.sizeBytes ?? 0;
  if (entry.status === "truncated") return cost("capped", Math.min(size, entry.loadedBytes ?? size));
  if (entry.status !== "loaded") return cost("not_loaded", 0);
  if (entry.loadTiming === "metadata_eager_body_lazy") {
    const eager = Math.min(size, metadataBytes);
    return cost("name_description", eager, size - eager);
  }
  return entry.loadTiming === "eager" ? cost("full_file", size) : cost("not_loaded", 0);
}

/** Bytes of the frontmatter `name` and `description` values, the part of a skill or subagent that loads at session start. */
export function frontmatterEagerBytes(text: string): number {
  const { name, description } = readFrontmatter(text);
  return [name, description].reduce<number>((sum, value) => sum + (value === undefined ? 0 : Buffer.byteLength(value.trim())), 0);
}

/** String `name` and `description` from YAML frontmatter; anything else, or unparseable YAML, is absent. */
export function readFrontmatter(text: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return {};
  let data: unknown;
  try {
    data = parseYAML(match[1]);
  } catch {
    return {};
  }
  if (typeof data !== "object" || data === null) return {};
  const { name, description } = data as Record<string, unknown>;
  return { ...(typeof name === "string" ? { name } : {}), ...(typeof description === "string" ? { description } : {}) };
}

export function agentCost(costs: EntryCost[], ownership: Record<BlockOwner, number>): AgentCost {
  const sum = (key: "sessionStartBytes" | "onUseBytes") => costs.reduce((total, item) => total + item[key], 0);
  const sessionStartBytes = sum("sessionStartBytes");
  const onUseBytes = sum("onUseBytes");
  const byOwner = Object.fromEntries(BLOCK_OWNERS.map((owner) => [owner, { bytes: ownership[owner], tokens: estimateTokens(ownership[owner]) }])) as AgentCost["byOwner"];
  return { sessionStartBytes, sessionStartTokens: estimateTokens(sessionStartBytes), onUseBytes, onUseTokens: estimateTokens(onUseBytes), byOwner, mcpToolSchemas: "not_measured" };
}
