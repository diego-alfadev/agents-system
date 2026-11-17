#!/usr/bin/env bun

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { loadInstalledTarget, resolveRuntimePaths, resolveUserPath, targetRegistrationReviewCommand } from "./runtime";
import { buildAdoptionDraft, planAdoptionSpan, writeAdoptionDraft } from "../src/application/adopt-existing";
import { readTargetRegistration } from "../src/application/target-registration";

const USAGE = "Usage: gentlesmith adopt --target <installed-target> [--out <draft-dir>] [--json]";

interface PreviewReport {
  changes: Array<Record<string, string>>;
  conflicts: string[];
  previewHash?: string;
  previewPath?: string;
  nextAction: string;
}

export interface AdoptDependencies {
  preview: (profile: string, target: string) => Promise<PreviewReport>;
}

export async function runAdopt(args: string[], deps: AdoptDependencies): Promise<void> {
  const options = parseArgs(args);
  const paths = resolveRuntimePaths();
  const name = options.target;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) throw new Error(`Invalid target name: ${name}`);
  const installed = await loadInstalledTarget(paths, name);
  if (!installed) throw new Error(`Target not installed: ${name}. Install and register it first: gentlesmith target add ${name}`);
  if (installed.spec.enabled !== true) throw new Error(`Target is disabled or lacks an explicit enabled: true binding: ${name}`);
  if (installed.spec.mode !== "managed-block" && installed.spec.mode !== "prepend") {
    throw new Error(`Adopt supports managed-block or prepend targets; ${name} uses ${installed.spec.mode}.`);
  }
  let registration: Awaited<ReturnType<typeof readTargetRegistration>>;
  try { registration = await readTargetRegistration(paths.runtimeHome, name); }
  catch (error) {
    throw new Error(`Target ${name} registration is stale or invalid; inspect it with ${targetRegistrationReviewCommand(paths, name)}. ${error instanceof Error ? error.message : String(error)}`);
  }
  if (registration === null) throw new Error(`Target ${name} is not registered. Review registration first: ${targetRegistrationReviewCommand(paths, name)}`);

  const destination = resolveUserPath(installed.spec.destination);
  let source: Buffer;
  try { source = await readFile(destination); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    source = Buffer.alloc(0);
  }
  const span = planAdoptionSpan(source);
  const draft = buildAdoptionDraft({ adopted: span.adopted, profileName: `adopted-${name}`, targetName: name });
  // The digest suffix lets a re-adopt after the hand-written bytes changed write a fresh
  // draft without touching one an earlier transaction may reference.
  const outDir = resolveUserPath(options.out ?? join(paths.runtimeHome, "drafts", `adopted-${name}-${span.adoptedSha256.slice(0, 12)}`));
  const manifest = await writeAdoptionDraft(outDir, draft);

  let report: PreviewReport;
  try {
    report = await deps.preview(manifest, name);
    const planned = report.changes.some(change => change.kind === "destination" && change.action === "adopt-span");
    if (report.conflicts.length > 0 || !report.previewHash || !planned) {
      throw new Error(report.conflicts.join("; ") || "the preview did not plan an in-place adoption");
    }
  } catch (error) {
    // The draft directory was created by this run and nothing else references it yet.
    await rm(outDir, { recursive: true, force: true });
    throw new Error(`Adoption preview blocked; the draft was removed and nothing was written. ${error instanceof Error ? error.message : String(error)}`);
  }

  const result = {
    mode: "read-only",
    target: { name, agent: installed.spec.agent, mode: installed.spec.mode, destination },
    draft: { directory: outDir, manifest,
      artifacts: draft.artifacts.map(({ ref, heading, start, end }) => ({ ref, ...(heading === undefined ? {} : { heading }), bytes: end - start })) },
    adoption: { adoptedBytes: span.adopted.length, selectedBytes: span.deleteEnd, adoptedSha256: span.adoptedSha256,
      selectedSha256: span.selectedSha256, preservedBytes: span.remainder.length },
    changes: report.changes,
    conflicts: report.conflicts,
    previewHash: report.previewHash,
    previewPath: report.previewPath,
    nextAction: report.nextAction,
    nextActionJson: `${report.nextAction} --json`,
  };
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Adoption preview: ${name} → ${destination}`);
  console.log(`Draft: ${manifest} (${draft.artifacts.length} artifact(s))`);
  console.log(`Adopted bytes: ${span.adopted.length}; foreign bytes preserved: ${span.remainder.length}`);
  console.log("Apply wraps these exact bytes in Gentlesmith marker lines; a newline is added only where the original lacks the line break a marker needs.");
  console.log(`Preview hash: ${report.previewHash}`);
  console.log("Review this result, then run:");
  console.log(report.nextAction);
}

function parseArgs(args: string[]): { target: string; out?: string; json: boolean } {
  const seen = new Set<string>();
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (!["--target", "--out", "--json"].includes(flag) || seen.has(flag)) throw new Error(USAGE);
    seen.add(flag);
    if (flag === "--json") continue;
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(USAGE);
    values[flag] = value;
  }
  if (!values["--target"]) throw new Error(USAGE);
  return { target: values["--target"], ...(values["--out"] ? { out: values["--out"] } : {}), json: seen.has("--json") };
}
