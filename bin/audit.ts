#!/usr/bin/env bun

import { homedir } from "node:os";
import type { AgentId } from "../src/domain/load-rules";
import type { OwnedBlock } from "../src/domain/block-ownership";
import { LOAD_MAP_AGENTS } from "../src/application/load-map";
import { buildAudit, type AuditEntry, type AuditAgent, type AuditFinding, type AuditResult } from "../src/application/audit";
import { BYTES_PER_TOKEN } from "../src/domain/token-cost";
import { createNodeLoadMapFs } from "../src/adapters/node-load-map-fs";

export async function runAudit(args = process.argv.slice(3)): Promise<void> {
  let agents: AgentId[] | undefined;
  let json = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--agent") {
      const requested = args[++index];
      if (!requested || !LOAD_MAP_AGENTS.includes(requested as AgentId)) {
        fail(`Unknown agent: ${requested ?? "(missing)"}. Expected one of: ${LOAD_MAP_AGENTS.join(", ")}`);
      }
      agents = [requested as AgentId];
    } else {
      fail(`Unknown option: ${arg}. Usage: gentlesmith audit [--agent <id>] [--json]`);
    }
  }
  const result = buildAudit(
    { home: homedir(), cwd: process.cwd(), env: process.env, platform: process.platform },
    createNodeLoadMapFs(),
    { agents },
  );
  console.log(json ? JSON.stringify(result, null, 2) : renderAudit(result));
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

export function renderAudit(result: AuditResult): string {
  const lines = [`gentlesmith — audit (load rules checked ${result.rulesCheckedAt})`];
  for (const agent of result.agents) {
    const entries = result.entries.filter((entry) => entry.agent === agent.id);
    const shown = entries.filter((entry) => entry.status !== "not_present");
    lines.push("", `${agent.id} (${agent.label}) — config home ${agent.configHome}${agent.configHomeSource === "default" ? "" : ` [${agent.configHomeSource}]`}`);
    for (const entry of shown) lines.push(...renderEntry(entry));
    lines.push(`  ${entries.length - shown.length} checked locations not present (use --json for the full map)`);
    lines.push(`  ownership (loaded bytes): ${Object.entries(agent.ownership).map(([owner, bytes]) => `${owner} ${bytes}`).join(" · ")}`);
    lines.push(...renderCost(agent.cost));
    lines.push(`  security: ${Object.entries(agent.findingCounts).map(([severity, count]) => `${severity} ${count}`).join(" · ")}`);
    for (const finding of result.findings) if (finding.agent === agent.id) lines.push(renderFinding(finding));
  }
  return lines.join("\n");
}

function renderCost(cost: AuditAgent["cost"]): string[] {
  const owners = Object.entries(cost.byOwner).map(([owner, { tokens }]) => `${owner} ${tokens}`).join(" · ");
  return [
    `  cost (estimate, ~${BYTES_PER_TOKEN} B/token): session start ${cost.sessionStartBytes} B ≈ ${cost.sessionStartTokens} tokens · skill/subagent bodies on use ${cost.onUseBytes} B ≈ ${cost.onUseTokens} tokens · MCP tool schemas not measured`,
    `  cost by owner (≈ tokens, instructions and rules only): ${owners}`,
  ];
}

function renderFinding(finding: AuditFinding): string {
  const where = finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
  return `    ${finding.severity.padEnd(8)} ${finding.category.padEnd(10)} ${where}  ${finding.message}`;
}

function renderEntry(entry: AuditEntry): string[] {
  const size = entry.sizeBytes === undefined ? "" : ` (${entry.sizeBytes} B)`;
  const tokens = entry.cost.sessionStartTokens > 0 ? ` ≈${entry.cost.sessionStartTokens} tok` : "";
  const out = [`  ${String(entry.order).padStart(3)} ${entry.status.padEnd(9)} ${entry.artifactKind.padEnd(12)} ${entry.scope.padEnd(13)} ${entry.path}${size}${tokens}`];
  if (entry.reason) out.push(`        ${entry.reason}`);
  for (const block of entry.blocks ?? []) out.push(renderBlock(block));
  return out;
}

function renderBlock(block: OwnedBlock): string {
  const label = block.id ?? block.diagnostic ?? "";
  const cut = block.cap === "partial" ? "  [cut by cap]" : block.cap === "beyond" ? "  [beyond cap, not loaded]" : "";
  const lines = `L${block.startLine}-${block.endLine}`;
  return `        ${block.owner.padEnd(11)} ${lines.padEnd(11)} ${`${block.bytes} B`.padStart(9)}  ${label}${cut}`.trimEnd();
}
