import { attributeBlocks, BLOCK_OWNERS, loadedBytesByOwner, type BlockOwner, type OwnedBlock } from "../domain/block-ownership";
import type { AgentId, LoadContext, LoadMapAgent, LoadMapEntry, LoadMapFs } from "../domain/load-rules";
import { buildLoadMap } from "./load-map";

export const AUDIT_SCHEMA = "gentlesmith.audit/v1";

export interface AuditFs extends LoadMapFs {
  readBytes(path: string): Uint8Array | null;
}

export interface AuditEntry extends LoadMapEntry {
  blocks?: OwnedBlock[];
}

export interface AuditAgent extends LoadMapAgent {
  ownership: Record<BlockOwner, number>;
}

export interface AuditResult {
  schema: typeof AUDIT_SCHEMA;
  rulesCheckedAt: string;
  agents: AuditAgent[];
  entries: AuditEntry[];
}

export function buildAudit(context: LoadContext, fs: AuditFs, options: { agents?: AgentId[] } = {}): AuditResult {
  const map = buildLoadMap(context, fs, options);
  const entries: AuditEntry[] = map.entries.map((entry) => {
    if (!isAttributable(entry)) return entry;
    const bytes = fs.readBytes(entry.path);
    return bytes ? { ...entry, blocks: attributeBlocks(bytes, { loadedBytes: entry.loadedBytes }) } : entry;
  });
  const agents = map.agents.map((agent) => {
    const ownership = Object.fromEntries(BLOCK_OWNERS.map((owner) => [owner, 0])) as Record<BlockOwner, number>;
    for (const entry of entries) {
      if (entry.agent !== agent.id || !entry.blocks) continue;
      for (const [owner, bytes] of Object.entries(loadedBytesByOwner(entry.blocks, entry.loadedBytes))) ownership[owner as BlockOwner] += bytes;
    }
    return { ...agent, ownership };
  });
  return { schema: AUDIT_SCHEMA, rulesCheckedAt: map.rulesCheckedAt, agents, entries };
}

function isAttributable(entry: LoadMapEntry): boolean {
  return (entry.artifactKind === "instructions" || entry.artifactKind === "rule")
    && (entry.status === "loaded" || entry.status === "truncated");
}
