import { RULES_CHECKED_AT, resolveLoadMap, type AgentId, type LoadContext, type LoadMapAgent, type LoadMapEntry, type LoadMapFs } from "../domain/load-rules";
import { LOAD_SPECS } from "../domain/load-rules/index";

export const LOAD_MAP_SCHEMA = "gentlesmith.load-map/v1";
export const LOAD_MAP_AGENTS: AgentId[] = LOAD_SPECS.map((spec) => spec.agent);

export interface LoadMapResult {
  schema: typeof LOAD_MAP_SCHEMA;
  rulesCheckedAt: string;
  agents: LoadMapAgent[];
  entries: LoadMapEntry[];
}

export function buildLoadMap(context: LoadContext, fs: LoadMapFs, options: { agents?: AgentId[] } = {}): LoadMapResult {
  const specs = options.agents ? LOAD_SPECS.filter((spec) => options.agents!.includes(spec.agent)) : LOAD_SPECS;
  const { agents, entries } = resolveLoadMap(specs, fs, context);
  return { schema: LOAD_MAP_SCHEMA, rulesCheckedAt: RULES_CHECKED_AT, agents, entries };
}
