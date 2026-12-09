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
import { duplicateCounts, findDuplicates, type DuplicateCounts, type DuplicateGroup, type McpSource, type SectionSource, type SkillSource } from "../domain/duplicates";
import { mcpServerDefinitions } from "../domain/mcp-servers";
import { redactSecrets } from "../domain/secret-detection";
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
  duplicateCounts: DuplicateCounts;
}

export interface AuditResult {
  schema: typeof AUDIT_SCHEMA;
  rulesCheckedAt: string;
  tokenEstimate: typeof TOKEN_ESTIMATE;
  agents: AuditAgent[];
  entries: AuditEntry[];
  findings: AuditFinding[];
  duplicates: DuplicateGroup[];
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
  const projectKeys = claudeRoot ? [claudeRoot, context.cwd] : [context.cwd];
  const findings = collectFindings(map.entries, fs, context, projectKeys);
  const duplicates = findDuplicates(duplicateSources(entries, fs, projectKeys), { homeDir: context.home });
  const agents = map.agents.map((agent) => {
    const ownership = Object.fromEntries(BLOCK_OWNERS.map((owner) => [owner, 0])) as Record<BlockOwner, number>;
    for (const entry of entries) {
      if (entry.agent !== agent.id || !entry.blocks) continue;
      for (const [owner, bytes] of Object.entries(loadedBytesByOwner(entry.blocks, entry.loadedBytes))) ownership[owner as BlockOwner] += bytes;
    }
    const findingCounts = Object.fromEntries(SECURITY_SEVERITIES.map((severity) => [severity, 0])) as Record<SecuritySeverity, number>;
    for (const finding of findings) if (finding.agent === agent.id) findingCounts[finding.severity]++;
    const cost = agentCost(entries.filter((entry) => entry.agent === agent.id).map((entry) => entry.cost), ownership);
    return { ...agent, ownership, findingCounts, cost, duplicateCounts: duplicateCounts(duplicates, agent.id) };
  });
  return redactPathSecrets({ schema: AUDIT_SCHEMA, rulesCheckedAt: map.rulesCheckedAt, tokenEstimate: TOKEN_ESTIMATE, agents, entries, findings, duplicates });
}

/** Runs last: file identity, dedupe and lookups need the real paths. Only secret values are
 * replaced, so a path without one, home prefix included, prints exactly as on disk. Block ids
 * come from marker text the user wrote, so they get the same treatment. */
function redactPathSecrets(result: AuditResult): AuditResult {
  const hide = (text: string) => redactSecrets(text, { homeDir: "" }).text;
  const hideOptional = <T extends string | null | undefined>(text: T): T => (typeof text === "string" ? hide(text) : text) as T;
  return {
    ...result,
    agents: result.agents.map((agent) => ({ ...agent, configHome: hide(agent.configHome), projectRoot: hideOptional(agent.projectRoot) })),
    entries: result.entries.map((entry) => ({
      ...entry,
      path: hide(entry.path),
      resolvedPath: hideOptional(entry.resolvedPath),
      reason: hideOptional(entry.reason),
      ...(entry.blocks ? { blocks: entry.blocks.map((block) => ({ ...block, id: hideOptional(block.id) })) } : {}),
    })),
    findings: result.findings.map((finding) => ({ ...finding, path: hide(finding.path) })),
    duplicates: result.duplicates.map((group) => ({ ...group, occurrences: group.occurrences.map((item) => ({ ...item, path: hide(item.path) })) }) as DuplicateGroup),
  };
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

/** Loaded content only, one read per agent and physical file: a config file listed as both
 * settings and mcp, or a file reached through a symlink, is one source. */
function duplicateSources(entries: AuditEntry[], fs: AuditFs, projectKeys: string[]) {
  const sections: SectionSource[] = [];
  const skills: SkillSource[] = [];
  const mcpServers: McpSource[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== "loaded" && entry.status !== "truncated") continue;
    const identity = entry.resolvedPath ?? entry.path;
    const located = { agent: entry.agent, path: entry.path, identity };
    if (isAttributable(entry)) {
      const bytes = fs.readBytes(entry.path);
      if (bytes) sections.push({ ...located, bytes, loadedBytes: entry.loadedBytes, blocks: entry.blocks });
    } else if (entry.artifactKind === "skill") {
      const text = fs.readText(entry.path);
      if (text !== null) skills.push({ ...located, text });
    } else if (hasMcpServers(entry)) {
      const key = `${entry.agent}\0${identity}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mcpServers.push(...mcpSources(entry, located, fs, projectKeys));
    }
  }
  return { sections, skills, mcpServers };
}

// Claude Code keeps MCP servers in ~/.claude.json and .mcp.json (mcp entries) and never in
// settings.json; Codex and OpenCode define them inside their main config (settings entries).
function hasMcpServers(entry: LoadMapEntry): boolean {
  if (STRUCTURE_SKIPPED.has(entry.ruleId)) return false;
  return entry.agent === "claude-code" ? entry.artifactKind === "mcp" : entry.artifactKind === "mcp" || entry.artifactKind === "settings";
}

function mcpSources(entry: LoadMapEntry, located: { agent: AgentId; path: string; identity: string }, fs: AuditFs, projectKeys: string[]): McpSource[] {
  const text = fs.readText(entry.path);
  if (text === null) return [];
  let config: unknown;
  try {
    config = fs.parseConfig(text, entry.path.endsWith(".toml") ? "toml" : "json");
  } catch {
    return [];
  }
  return mcpServerDefinitions(entry.agent, config, projectKeys).map((server) => ({
    ...located,
    scope: server.local ? "project_local" : entry.scope,
    name: server.name,
    target: server.command && server.command.length > 0 ? `command\0${server.command.join("\0")}` : server.url === undefined ? undefined : `url\0${server.url}`,
    line: uniqueLine(text, entry.agent === "codex" ? `mcp_servers.${server.name}` : JSON.stringify(server.name)),
  }));
}

/** A line only when the needle occurs once: a name defined at two scopes of one file has no single line. */
function uniqueLine(text: string, needle: string): number | undefined {
  const index = text.indexOf(needle);
  if (index < 0 || text.indexOf(needle, index + 1) >= 0) return undefined;
  return text.slice(0, index).split("\n").length;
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
