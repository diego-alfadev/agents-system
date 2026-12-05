#!/usr/bin/env bun

import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveRuntimePaths, resolveUserPath } from "./runtime";
import { resolveDestinationLink } from "../src/adapters/destination-link";
import {
  adoptionEditHint, buildAdoptionDraft, checkAdoptionTarget, describeUnmanagedSegments, planAdoptionSpan,
  planLegacyRegionAdoption, removeAdoptionDraft, writeAdoptionDraft, type AdoptionSpan, type LegacyRegionAdoption,
} from "../src/application/adopt-existing";
import { readStableImportSource, type ImportSourceSnapshot } from "../src/adapters/import-source-file";
import { recordOwnRegionSourceRead } from "../src/adapters/file-ownership-audit";
import { inspectManagedRegionBytes } from "../src/domain/managed-regions";
import { observeDeploymentStatus } from "../src/application/deployment-status";
import { managedSyncState } from "../src/application/guide-check";

const USAGE = "Usage: gentlesmith adopt --target <installed-target> [--out <draft-dir>] [--json]";

interface PreviewReport {
  changes: Array<Record<string, string>>;
  conflicts: string[];
  previewHash?: string;
  previewPath?: string;
  nextAction: string;
}

type RegionPlan = { kind: "gentlesmith-region"; legacy: LegacyRegionAdoption; snapshot: ImportSourceSnapshot };
/** Earlier Gentlesmith output (only its region interior may be read) or hand-written bytes, never both. */
type AdoptionPlan = RegionPlan | { kind: "hand-written"; span: AdoptionSpan };

async function planRegion(source: Buffer, destination: string): Promise<RegionPlan> {
  const legacy = planLegacyRegionAdoption(source);
  const { snapshot } = await readStableImportSource(destination);
  if (snapshot.sha256 !== legacy.fileSha256) throw new Error(`Destination changed while adopt was reading it: ${destination}`);
  return { kind: "gentlesmith-region", legacy, snapshot };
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
  const { installed } = target;
  // A linked destination is read at the file it resolves to; preview binds the link itself.
  const destination = (await resolveDestinationLink(target.destination))?.resolved ?? target.destination;
  let source: Buffer;
  try { source = await readFile(destination); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    source = Buffer.alloc(0);
  }
  // Any Gentlesmith marker means earlier Gentlesmith output: only its region interior may be read.
  const ownOutput = inspectManagedRegionBytes(source).markers.some(({ owner }) => owner === "gentlesmith");
  if (ownOutput) {
    const status = (await observeDeploymentStatus(paths)).targets.find(item => item.name === name);
    const managed = managedSyncState(status);
    if (managed) {
      const profile = resolveUserPath(status!.profile!);
      throw new Error(`Target ${name} is already managed by a registered Profile v1 binding (${managed}); adopt only takes over earlier Gentlesmith output that no binding manages, and nothing was written. `
        + `Inspect it with gentlesmith status; to change it, edit the sections of ${profile} and run gentlesmith v1 preview --profile ${quote(profile)} --target ${quote(name)}.`);
    }
  }
  const plan: AdoptionPlan = ownOutput ? await planRegion(source, destination) : { kind: "hand-written", span: planAdoptionSpan(source) };
  const [adopted, adoptedSha256] = plan.kind === "gentlesmith-region"
    ? [plan.legacy.interior, plan.legacy.interiorSha256] : [plan.span.adopted, plan.span.adoptedSha256];
  const draft = buildAdoptionDraft({ adopted, profileName: `adopted-${name}`, targetName: name,
    ...(plan.kind === "gentlesmith-region" ? { origin: "gentlesmith-region" as const } : {}) });
  // The digest suffix lets a re-adopt after the adopted bytes changed write a fresh
  // draft without touching one an earlier transaction may reference.
  const outDir = resolveUserPath(options.out ?? join(paths.runtimeHome, "drafts", `adopted-${name}-${adoptedSha256.slice(0, 12)}`));
  const { manifestPath: manifest, reused, createdParent } = await writeAdoptionDraft(outDir, draft);

  let report: PreviewReport & { previewHash: string };
  try {
    const preview = await deps.preview(manifest, name);
    const action = plan.kind === "gentlesmith-region" ? "replace-block" : "adopt-span";
    const planned = preview.changes.some(change => change.kind === "destination" && change.action === action);
    if (preview.conflicts.length > 0 || !preview.previewHash || !planned) {
      throw new Error(preview.conflicts.join("; ") || "the preview did not plan an in-place adoption");
    }
    report = { ...preview, previewHash: preview.previewHash };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // A reused draft predates this run and an earlier preview may reference it.
    if (reused) throw new Error(`Adoption preview blocked; the existing draft was kept and nothing was written. ${detail}`);
    // The draft directory was created by this run and nothing else references it yet.
    await removeAdoptionDraft(outDir, createdParent);
    throw new Error(`Adoption preview blocked; the draft was removed and nothing was written. ${detail}`);
  }

  const recordReceipt = async (region: RegionPlan): Promise<string> => {
    try {
      return (await recordOwnRegionSourceRead({ target: name, source: region.snapshot, regionSha256: region.legacy.interiorSha256,
        regionStart: region.legacy.regionStart, regionEnd: region.legacy.regionEnd, markerSyntax: region.legacy.syntax,
        previewHash: report.previewHash, draftManifest: manifest, auditRoot: join(paths.runtimeHome, "audit", "ownership-overrides"),
        trustedRoot: dirname(paths.runtimeHome) })).path;
    } catch (error) {
      // The receipt binds the preview hash, so it can only follow the preview; without it the saved
      // preview must not stay applicable. Apply re-reads that record, so removing it fails apply closed.
      if (report.previewPath) await rm(report.previewPath, { force: true });
      if (!reused) await removeAdoptionDraft(outDir, createdParent);
      throw new Error(`Adoption audit receipt could not be written; the preview was removed${reused ? " and the existing draft was kept" : " with the draft"}, and the destination was not changed. ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const recorded = plan.kind === "gentlesmith-region" ? { ...plan, receiptPath: await recordReceipt(plan) } : plan;
  const laterSteps = recorded.kind === "gentlesmith-region" ? describeUnmanagedSegments(recorded.legacy.unmanaged) : [];

  const result = {
    mode: "read-only",
    target: { name, agent: installed.spec.agent, mode: installed.spec.mode, destination },
    draft: { directory: outDir, manifest, reused,
      artifacts: draft.artifacts.map(({ ref, heading, fragment, start, end }) => ({ ref, ...(heading === undefined ? {} : { heading }),
        ...(fragment === undefined ? {} : { fragment }), bytes: end - start })) },
    adoption: recorded.kind === "gentlesmith-region"
      ? { source: "gentlesmith-region", adoptedBytes: recorded.legacy.interior.length, interiorSha256: recorded.legacy.interiorSha256,
          fileSha256: recorded.legacy.fileSha256, regionStart: recorded.legacy.regionStart, regionEnd: recorded.legacy.regionEnd,
          markerSyntax: recorded.legacy.syntax, markersRewritten: recorded.legacy.markersRewritten, foreignRegions: recorded.legacy.foreignRegions,
          preservedBytes: source.length - (recorded.legacy.regionEnd - recorded.legacy.regionStart), unmanaged: recorded.legacy.unmanaged,
          auditReceipt: recorded.receiptPath }
      : { source: "hand-written", adoptedBytes: recorded.span.adopted.length, selectedBytes: recorded.span.deleteEnd,
          adoptedSha256: recorded.span.adoptedSha256, selectedSha256: recorded.span.selectedSha256, preservedBytes: recorded.span.remainder.length },
    changes: report.changes,
    conflicts: report.conflicts,
    previewHash: report.previewHash,
    previewPath: report.previewPath,
    nextAction: report.nextAction,
    nextActionJson: `${report.nextAction} --json`,
    editThenPreview: adoptionEditHint({ directory: outDir, manifest, targetName: name, artifacts: draft.artifacts }),
    laterSteps,
  };
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Adoption preview: ${name} → ${destination}`);
  console.log(`Draft: ${manifest} (${draft.artifacts.length} artifact(s))${reused ? "; reused the unchanged draft from an earlier adopt" : ""}`);
  if (recorded.kind === "gentlesmith-region") {
    const { legacy } = recorded;
    console.log(`Earlier Gentlesmith output: read only the interior of its region (${legacy.interior.length} bytes, sha256 ${legacy.interiorSha256}).`);
    console.log(`Foreign regions kept byte for byte: ${legacy.foreignRegions}. Audit receipt: ${recorded.receiptPath}`);
    console.log(legacy.markersRewritten
      ? "Apply keeps every byte except the two agents-system marker lines, which become the current Gentlesmith markers; undo restores them."
      : "Apply leaves the file byte-identical; it only puts the region under a registered Profile v1 binding with an undo receipt.");
    for (const line of laterSteps) console.log(`Later step: ${line}`);
  } else {
    console.log(`Adopted bytes: ${recorded.span.adopted.length}; foreign bytes preserved: ${recorded.span.remainder.length}`);
    console.log("Apply wraps these exact bytes in Gentlesmith marker lines; a newline is added only where the original lacks the line break a marker needs.");
  }
  console.log(`Preview hash: ${report.previewHash}`);
  console.log("Review this result, then run:");
  console.log(report.nextAction);
  console.log("To change the content instead of only wrapping it, run the command above first, then edit one of these draft section files:");
  for (const section of result.editThenPreview.sections) {
    const label = section.fragment !== undefined ? `fragment ${section.fragment}` : section.heading === undefined ? "text before the first H2" : `## ${section.heading}`;
    console.log(`  ${section.path} (${label})`);
  }
  console.log("Then preview the edit and apply only the command that preview prints:");
  console.log(result.editThenPreview.command);
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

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
