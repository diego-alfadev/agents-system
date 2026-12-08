import { attributeBlocks, BLOCK_OWNERS, loadedBytesByOwner, type BlockOwner, type OwnedBlock } from "../domain/block-ownership";
import type { AgentId, LoadContext, LoadMapAgent, LoadMapEntry, LoadMapFs } from "../domain/load-rules";
import {
  claudeMcpFindings,
  claudeSettingsFindings,
  codexConfigFindings,
  findSecrets,
  opencodeConfigFindings,
  SECURITY_SEVERITIES,
  type SecurityFinding,
  type SecuritySeverity,
} from "../domain/security-findings";
import { agentCost, entryCost, frontmatterEagerBytes, TOKEN_ESTIMATE, type AgentCost, type EntryCost } from "../domain/token-cost";
import { buildLoadMap } from "./load-map";

export const AUDIT_SCHEMA = "gentlesmith.audit/v1";

export type ConfigFormat = "json" | "toml";

export interface AuditFs extends LoadMapFs {
  readBytes(path: string): Uint8Array | null;
  /** Throws when the text is not valid in the given format. JSON accepts comments and trailing commas. */
  parseConfig(text: string, format: ConfigFormat): unknown;
}

export interface AuditEntry extends LoadMapEntry {
  blocks?: OwnedBlock[];
  cost: EntryCost;
}

export interface AuditFinding extends SecurityFinding {
  agent: AgentId;
  path: string;
}

export interface AuditAgent extends LoadMapAgent {
  ownership: Record<BlockOwner, number>;
  findingCounts: Record<SecuritySeverity, number>;
  cost: AgentCost;
}

export interface AuditResult {
  schema: typeof AUDIT_SCHEMA;
  rulesCheckedAt: string;
  tokenEstimate: typeof TOKEN_ESTIMATE;
  agents: AuditAgent[];
  entries: AuditEntry[];
  findings: AuditFinding[];
}

// ~/.claude.json also holds per-project history: it is not scanned as text, and its MCP
// env and header values are scanned one by one instead.
const MCP_SECTIONS_ONLY = new Set(["claude-user-mcp"]);
// requirements.toml constrains config.toml with its own schema; its keys mean allowed values, not settings.
const STRUCTURE_SKIPPED = new Set(["codex-managed-requirements"]);

export function buildAudit(context: LoadContext, fs: AuditFs, options: { agents?: AgentId[] } = {}): AuditResult {
  const map = buildLoadMap(context, fs, options);
  const entries: AuditEntry[] = map.entries.map((entry) => {
    const costed = { ...entry, cost: entryCost(entry, metadataBytes(entry, fs)) };
    if (!isAttributable(entry)) return costed;
    const bytes = fs.readBytes(entry.path);
    return bytes ? { ...costed, blocks: attributeBlocks(bytes, { loadedBytes: entry.loadedBytes }) } : costed;
  });
  const claudeRoot = map.agents.find((agent) => agent.id === "claude-code")?.projectRoot;
  const findings = collectFindings(map.entries, fs, context, claudeRoot ? [claudeRoot, context.cwd] : [context.cwd]);
  const agents = map.agents.map((agent) => {
    const ownership = Object.fromEntries(BLOCK_OWNERS.map((owner) => [owner, 0])) as Record<BlockOwner, number>;
    for (const entry of entries) {
      if (entry.agent !== agent.id || !entry.blocks) continue;
      for (const [owner, bytes] of Object.entries(loadedBytesByOwner(entry.blocks, entry.loadedBytes))) ownership[owner as BlockOwner] += bytes;
    }
    const findingCounts = Object.fromEntries(SECURITY_SEVERITIES.map((severity) => [severity, 0])) as Record<SecuritySeverity, number>;
    for (const finding of findings) if (finding.agent === agent.id) findingCounts[finding.severity]++;
    const cost = agentCost(entries.filter((entry) => entry.agent === agent.id).map((entry) => entry.cost), ownership);
    return { ...agent, ownership, findingCounts, cost };
  });
  return { schema: AUDIT_SCHEMA, rulesCheckedAt: map.rulesCheckedAt, tokenEstimate: TOKEN_ESTIMATE, agents, entries, findings };
}

function collectFindings(entries: LoadMapEntry[], fs: AuditFs, context: LoadContext, projectKeys: string[]): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== "loaded" && entry.status !== "truncated") continue;
    const key = `${entry.agent}\0${entry.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = fs.readText(entry.path);
    if (text === null) continue;
    const add = (items: SecurityFinding[]) => findings.push(...items.map((item) => ({ ...item, agent: entry.agent, path: entry.path })));
    const sectionsOnly = MCP_SECTIONS_ONLY.has(entry.ruleId);
    if (!sectionsOnly) add(findSecrets(text));
    if ((entry.artifactKind !== "settings" && entry.artifactKind !== "mcp") || STRUCTURE_SKIPPED.has(entry.ruleId)) continue;
    let config: unknown;
    try {
      config = fs.parseConfig(text, entry.path.endsWith(".toml") ? "toml" : "json");
    } catch {
      add([{ severity: "warning", category: "config", code: "unparseable", message: `${entry.artifactKind} file could not be parsed; its settings were not inspected` }]);
      continue;
    }
    add(structuralFindings(entry, config, text, context, { scanValues: sectionsOnly, projectKeys }));
  }
  return findings;
}

function structuralFindings(entry: LoadMapEntry, config: unknown, text: string, context: LoadContext, mcp: { scanValues: boolean; projectKeys: string[] }): SecurityFinding[] {
  const agent: AgentId = entry.agent;
  switch (agent) {
    case "claude-code":
      return entry.artifactKind === "mcp"
        ? claudeMcpFindings(config, text, { homeDir: context.home, ...mcp })
        : claudeSettingsFindings(config, text, { scope: entry.scope, homeDir: context.home });
    case "codex":
      return codexConfigFindings(config, text, { homeDir: context.home });
    case "opencode":
      return opencodeConfigFindings(config, text, { homeDir: context.home });
    default: {
      const unhandled: never = agent;
      throw new Error(`no security rules for agent ${String(unhandled)}`);
    }
  }
}

function metadataBytes(entry: LoadMapEntry, fs: AuditFs): number {
  if (entry.status !== "loaded" || entry.loadTiming !== "metadata_eager_body_lazy") return 0;
  const text = fs.readText(entry.path);
  return text === null ? 0 : frontmatterEagerBytes(text);
}

function isAttributable(entry: LoadMapEntry): boolean {
  return (entry.artifactKind === "instructions" || entry.artifactKind === "rule")
    && (entry.status === "loaded" || entry.status === "truncated");
}
