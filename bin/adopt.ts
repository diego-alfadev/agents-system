#!/usr/bin/env bun

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { resolveRuntimePaths, resolveUserPath } from "./runtime";
import { adoptionEditHint, buildAdoptionDraft, checkAdoptionTarget, planAdoptionSpan, writeAdoptionDraft } from "../src/application/adopt-existing";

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
  const target = await checkAdoptionTarget(paths, name);
  if (!target.ok) throw new Error(target.message);
  const { installed, destination } = target;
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
  const { manifestPath: manifest, reused } = await writeAdoptionDraft(outDir, draft);

  let report: PreviewReport;
  try {
    report = await deps.preview(manifest, name);
    const planned = report.changes.some(change => change.kind === "destination" && change.action === "adopt-span");
    if (report.conflicts.length > 0 || !report.previewHash || !planned) {
      throw new Error(report.conflicts.join("; ") || "the preview did not plan an in-place adoption");
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // A reused draft predates this run and an earlier preview may reference it.
    if (reused) throw new Error(`Adoption preview blocked; the existing draft was kept and nothing was written. ${detail}`);
    // The draft directory was created by this run and nothing else references it yet.
    await rm(outDir, { recursive: true, force: true });
    throw new Error(`Adoption preview blocked; the draft was removed and nothing was written. ${detail}`);
  }

  const result = {
    mode: "read-only",
    target: { name, agent: installed.spec.agent, mode: installed.spec.mode, destination },
    draft: { directory: outDir, manifest, reused,
      artifacts: draft.artifacts.map(({ ref, heading, start, end }) => ({ ref, ...(heading === undefined ? {} : { heading }), bytes: end - start })) },
    adoption: { adoptedBytes: span.adopted.length, selectedBytes: span.deleteEnd, adoptedSha256: span.adoptedSha256,
      selectedSha256: span.selectedSha256, preservedBytes: span.remainder.length },
    changes: report.changes,
    conflicts: report.conflicts,
    previewHash: report.previewHash,
    previewPath: report.previewPath,
    nextAction: report.nextAction,
    nextActionJson: `${report.nextAction} --json`,
    editThenPreview: adoptionEditHint({ directory: outDir, manifest, targetName: name, artifacts: draft.artifacts }),
  };
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Adoption preview: ${name} → ${destination}`);
  console.log(`Draft: ${manifest} (${draft.artifacts.length} artifact(s))${reused ? "; reused the unchanged draft from an earlier adopt" : ""}`);
  console.log(`Adopted bytes: ${span.adopted.length}; foreign bytes preserved: ${span.remainder.length}`);
  console.log("Apply wraps these exact bytes in Gentlesmith marker lines; a newline is added only where the original lacks the line break a marker needs.");
  console.log(`Preview hash: ${report.previewHash}`);
  console.log("Review this result, then run:");
  console.log(report.nextAction);
  console.log("To change the content instead of only wrapping it, run the command above first, then edit one of these draft section files:");
  for (const section of result.editThenPreview.sections) {
    console.log(`  ${section.path} (${section.heading === undefined ? "text before the first H2" : `## ${section.heading}`})`);
  }
  console.log("Then preview the edit and apply only the command that preview prints:");
  console.log(result.editThenPreview.command);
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
