#!/usr/bin/env bun

import { observeDeploymentStatus, type TargetStatus } from "../src/application/deployment-status";
import { resolveRuntimePaths } from "./runtime";

export async function runStatus(args: string[] = []): Promise<void> {
  if (args.some(arg => arg !== "--json") || args.length > 1) throw new Error("Usage: gentlesmith status [--json] (read-only)");
  const report = await observeDeploymentStatus(resolveRuntimePaths());
  if (args.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log("gentlesmith — STATUS");
  console.log(`home: ${report.runtimeHome}`);
  console.log("Scope: current bound desired profile versus live Gentlesmith-owned region only.");
  for (const warning of report.warnings) console.log(`Warning: installed target inspection unknown — ${warning}`);
  if (report.targets.length === 0) {
    if (report.warnings.length > 0) return;
    console.log("\nNo installed targets found.");
    console.log("Inspect with `gentlesmith scan`; `gentlesmith import jarvis` is a separate draft-creation action.");
    return;
  }
  printTable(report.targets);
  for (const status of report.targets) {
    for (const warning of status.warnings) console.log(`  - ${status.name}: ${warning}`);
    if (status.syncState !== "in-sync") console.log(`  - ${status.name}: ${status.nextAction}`);
  }
  console.log("\nEquality is not proof of agent behavior, historical profile identity or write permission.");
}

function printTable(statuses: TargetStatus[]): void {
  const headers = ["target", "desired profile", "observed", "enabled", "agent", "mode"];
  const rows = statuses.map(status => [
    status.name, status.profile ?? "unknown", status.syncState,
    status.enabled === null ? "unknown" : String(status.enabled), status.agent ?? "unknown", status.mode ?? "unknown",
  ]);
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map(row => row[i]!.length)));
  const line = (row: string[]) => row.map((value, i) => value.padEnd(widths[i]!)).join("  ");
  console.log(`\n${line(headers)}`);
  console.log(line(widths.map(width => "-".repeat(width))));
  for (const row of rows) console.log(line(row));
}
