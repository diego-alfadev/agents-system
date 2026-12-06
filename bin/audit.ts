#!/usr/bin/env bun

import { homedir } from "node:os";
import type { AgentId, LoadMapEntry } from "../src/domain/load-rules";
import { buildLoadMap, LOAD_MAP_AGENTS, type LoadMapResult } from "../src/application/load-map";
import { createNodeLoadMapFs } from "../src/adapters/node-load-map-fs";

export async function runAudit(args = process.argv.slice(3)): Promise<void> {
  const agentIndex = args.indexOf("--agent");
  let agents: AgentId[] | undefined;
  if (agentIndex !== -1) {
    const requested = args[agentIndex + 1];
    if (!requested || !LOAD_MAP_AGENTS.includes(requested as AgentId)) {
      console.error(`Unknown agent: ${requested ?? "(missing)"}. Expected one of: ${LOAD_MAP_AGENTS.join(", ")}`);
      process.exit(1);
    }
    agents = [requested as AgentId];
  }
  const result = buildLoadMap(
    { home: homedir(), cwd: process.cwd(), env: process.env, platform: process.platform },
    createNodeLoadMapFs(),
    { agents },
  );
  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(renderLoadMap(result));
}

export function renderLoadMap(result: LoadMapResult): string {
  const lines = [`gentlesmith — audit (load rules checked ${result.rulesCheckedAt})`];
  for (const agent of result.agents) {
    const entries = result.entries.filter((entry) => entry.agent === agent.id);
    const shown = entries.filter((entry) => entry.status !== "not_present");
    lines.push("", `${agent.id} (${agent.label}) — config home ${agent.configHome}${agent.configHomeSource === "default" ? "" : ` [${agent.configHomeSource}]`}`);
    for (const entry of shown) lines.push(renderEntry(entry));
    lines.push(`  ${entries.length - shown.length} checked locations not present (use --json for the full map)`);
  }
  return lines.join("\n");
}

function renderEntry(entry: LoadMapEntry): string {
  const size = entry.sizeBytes === undefined ? "" : ` (${entry.sizeBytes} B)`;
  const head = `  ${String(entry.order).padStart(3)} ${entry.status.padEnd(9)} ${entry.artifactKind.padEnd(12)} ${entry.scope.padEnd(13)} ${entry.path}${size}`;
  return entry.reason ? `${head}\n        ${entry.reason}` : head;
}
