import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stringify as stringifyYAML } from "yaml";
import {
  BLOCK_END, BLOCK_START, loadInstalledTarget, resolveUserPath, targetRegistrationReviewCommand,
  type NamedTarget, type RuntimePaths,
} from "../../bin/runtime";
import { containsGentleAiMarkerLiteral, inspectManagedRegionBytes, spliceGentlesmithBytes } from "../domain/managed-regions";
import { locateOwnRegionInterior } from "../domain/generated-output";
import { findMarkdownH2ByteSections } from "../domain/markdown-h2-sections";
import type { OwnershipEvidenceBatch } from "../domain/ownership";
import { readTargetRegistration } from "./target-registration";
import { proveWriteFootprint, type WriteFootprintIdentity, type WriteFootprintIntent, type WriteFootprintProof } from "../domain/write-footprint";

export type AdoptionRefusalCode =
  | "empty" | "not-utf8" | "byte-order-mark" | "malformed-markers" | "gentlesmith-region-present"
  | "split-unmanaged" | "nothing-unmanaged" | "foreign-marker-literal"
  | "multiple-gentlesmith-regions" | "no-gentlesmith-region" | "region-layout";

export class AdoptionRefusal extends Error {
  constructor(readonly code: AdoptionRefusalCode, message: string) {
    super(message);
    this.name = "AdoptionRefusal";
  }
}

/** The unmanaged bytes to take over. `deleteEnd` covers the adopted bytes plus, before
 * foreign regions, the one newline that the existing splice separator re-creates. */
export interface AdoptionSpan {
  deleteStart: 0;
  deleteEnd: number;
  adopted: Buffer;
  remainder: Buffer;
  adoptedSha256: string;
  selectedSha256: string;
}

export interface AdoptionDraftArtifact {
  ref: string;
  name: string;
  heading?: string;
  fragment?: string;
  start: number;
  end: number;
}

export interface AdoptionDraft {
  manifest: string;
  files: Array<{ ref: string; bytes: Buffer }>;
  artifacts: AdoptionDraftArtifact[];
}

export type AdoptionTargetCheck =
  | { ok: true; installed: NamedTarget; destination: string }
  | { ok: false; code: "not-installed" | "disabled" | "unsupported-mode" | "unregistered" | "registration-invalid";
      message: string; installed?: NamedTarget; registrationCommand?: string };

/** Target preconditions shared by `adopt` and `guide --check`, so the two cannot disagree. Reads only. */
export async function checkAdoptionTarget(paths: RuntimePaths, name: string): Promise<AdoptionTargetCheck> {
  const installed = await loadInstalledTarget(paths, name);
  if (!installed) {
    return { ok: false, code: "not-installed", message: `Target not installed: ${name}. Install and register it first: gentlesmith target add ${name}` };
  }
  if (installed.spec.enabled !== true) {
    return { ok: false, code: "disabled", installed, message: `Target is disabled or lacks an explicit enabled: true binding: ${name}` };
  }
  if (installed.spec.mode !== "managed-block" && installed.spec.mode !== "prepend") {
    return { ok: false, code: "unsupported-mode", installed, message: `Adopt supports managed-block or prepend targets; ${name} uses ${installed.spec.mode}.` };
  }
  const registrationCommand = targetRegistrationReviewCommand(paths, name);
  let registered: boolean;
  try { registered = (await readTargetRegistration(paths.runtimeHome, name)) !== null; }
  catch (error) {
    return { ok: false, code: "registration-invalid", installed, registrationCommand,
      message: `Target ${name} registration is stale or invalid; inspect it with ${registrationCommand}. ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!registered) {
    return { ok: false, code: "unregistered", installed, registrationCommand,
      message: `Target ${name} is not registered. Review registration first: ${registrationCommand}` };
  }
  return { ok: true, installed, destination: resolveUserPath(installed.spec.destination) };
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const sha256 = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const blank = (value: Uint8Array) => Buffer.from(value).toString("utf8").trim().length === 0;

export function planAdoptionSpan(source: Uint8Array): AdoptionSpan {
  const bytes = Buffer.from(source);
  if (bytes.subarray(0, 3).equals(BOM)) {
    throw new AdoptionRefusal("byte-order-mark", "Destination starts with a UTF-8 byte-order mark; adoption cannot reproduce it exactly.");
  }
  try { new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new AdoptionRefusal("not-utf8", "Destination is not valid UTF-8; refusing to adopt opaque bytes."); }
  if (blank(bytes)) throw new AdoptionRefusal("empty", "Destination is empty or whitespace-only; there is nothing to adopt.");

  const inspection = inspectManagedRegionBytes(bytes);
  if (inspection.classification === "malformed" || inspection.diagnostics.length > 0) {
    const details = inspection.diagnostics.map(({ code, line, column }) => `${code} at ${line}:${column}`).join(", ");
    throw new AdoptionRefusal("malformed-markers", `Destination has malformed managed-region markers${details ? `: ${details}` : ""}. Fix them before adopting.`);
  }
  if (inspection.markers.some(({ owner }) => owner === "gentlesmith")) {
    throw new AdoptionRefusal("gentlesmith-region-present", "Destination already contains a Gentlesmith region; adopt only takes over files with no Gentlesmith output.");
  }

  const spans = inspection.topLevelSpans;
  const prefixEnd = spans[0]?.range.utf8Start ?? bytes.length;
  let cursor = prefixEnd;
  for (const span of spans) {
    if (!blank(bytes.subarray(cursor, span.range.utf8Start))) throw splitRefusal();
    cursor = span.range.utf8End;
  }
  if (!blank(bytes.subarray(cursor))) throw splitRefusal();

  const prefix = bytes.subarray(0, prefixEnd);
  if (blank(prefix)) {
    throw new AdoptionRefusal("nothing-unmanaged", "Destination holds only foreign managed regions; there is no hand-written content to adopt.");
  }
  if (containsGentleAiMarkerLiteral(prefix.toString("utf8"))) {
    throw new AdoptionRefusal("foreign-marker-literal",
      "Hand-written content contains a literal gentle-ai marker string; gentle-ai may delete or rewrite it on its next sync. Remove or reword it, then adopt again.");
  }
  // Before foreign regions the splice re-inserts "\n\n"; keeping one original newline
  // outside the region makes the result differ from the source by the marker lines only.
  const text = prefix.toString("utf8");
  const separator = spans.length === 0 ? 0 : text.endsWith("\r\n\r\n") ? 2 : text.endsWith("\n\n") ? 1 : 0;
  const adopted = Buffer.from(prefix.subarray(0, prefix.length - separator));
  return { deleteStart: 0, deleteEnd: prefixEnd, adopted, remainder: Buffer.from(bytes.subarray(prefixEnd)),
    adoptedSha256: sha256(adopted), selectedSha256: sha256(prefix) };
}

export interface UnmanagedSegment {
  start: number;
  end: number;
  nonBlankLines: number;
  position: "before-gentlesmith-region" | "after-gentlesmith-region";
}

/** Earlier Gentlesmith output: the interior of our one region becomes the adopted source. */
export interface LegacyRegionAdoption {
  interior: Buffer;
  interiorSha256: string;
  fileSha256: string;
  regionStart: number;
  regionEnd: number;
  syntax: "gentlesmith-canonical" | "gentlesmith-legacy";
  /** The agents-system style cannot be written by the own-region splice; only its two marker lines change. */
  markersRewritten: boolean;
  foreignRegions: number;
  /** Text outside every managed region. It stays where it is and is not adopted. */
  unmanaged: UnmanagedSegment[];
}

export function planLegacyRegionAdoption(source: Uint8Array): LegacyRegionAdoption {
  const bytes = Buffer.from(source);
  if (bytes.subarray(0, 3).equals(BOM)) {
    throw new AdoptionRefusal("byte-order-mark", "Destination starts with a UTF-8 byte-order mark; adoption cannot reproduce it exactly.");
  }
  try { new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new AdoptionRefusal("not-utf8", "Destination is not valid UTF-8; refusing to adopt opaque bytes."); }
  if (blank(bytes)) throw new AdoptionRefusal("empty", "Destination is empty or whitespace-only; there is nothing to adopt.");
  const located = locateOwnRegionInterior(bytes);
  if ("refusal" in located) {
    const messages: Record<typeof located.refusal, string> = {
      "malformed-markers": `Destination has malformed managed-region markers${located.detail ? `: ${located.detail}` : ""}. Fix them before adopting.`,
      "multiple-gentlesmith-regions": "Destination holds more than one Gentlesmith region; keep exactly one before adopting.",
      "no-gentlesmith-region": "Destination holds no Gentlesmith region.",
      "region-layout": "The Gentlesmith region's markers are not on their own lines; adopt cannot reproduce its bytes exactly.",
      empty: "The Gentlesmith region is empty; there is nothing to adopt.",
    };
    throw new AdoptionRefusal(located.refusal, messages[located.refusal]);
  }
  const interior = Buffer.from(bytes.subarray(located.start, located.end));
  if (containsGentleAiMarkerLiteral(interior.toString("utf8"))) {
    throw new AdoptionRefusal("foreign-marker-literal",
      "The Gentlesmith region contains a literal gentle-ai marker string; gentle-ai may delete or rewrite it on its next sync. Remove or reword it, then adopt again.");
  }
  const spans = inspectManagedRegionBytes(bytes).topLevelSpans;
  const unmanaged: UnmanagedSegment[] = [];
  let cursor = 0;
  for (const span of [...spans, undefined]) {
    const end = span?.range.utf8Start ?? bytes.length;
    const text = bytes.subarray(cursor, end).toString("utf8");
    const nonBlankLines = text.split("\n").filter(line => line.trim().length > 0).length;
    if (nonBlankLines > 0) {
      unmanaged.push({ start: cursor, end, nonBlankLines,
        position: end <= located.regionStart ? "before-gentlesmith-region" : "after-gentlesmith-region" });
    }
    if (span) cursor = span.range.utf8End;
  }
  return {
    interior, interiorSha256: sha256(interior), fileSha256: sha256(bytes),
    regionStart: located.regionStart, regionEnd: located.regionEnd,
    syntax: located.syntax === "gentlesmith-legacy" ? "gentlesmith-legacy" : "gentlesmith-canonical",
    markersRewritten: located.syntax !== "gentlesmith-canonical",
    foreignRegions: spans.filter(({ owner }) => owner !== "gentlesmith").length,
    unmanaged,
  };
}

/** One line per unmanaged segment, for adopt and guide --check to show as a separate later step. */
export function describeUnmanagedSegments(segments: readonly UnmanagedSegment[]): string[] {
  return segments.map(({ start, end, nonBlankLines, position }) =>
    `${nonBlankLines} unmanaged line(s) ${position === "before-gentlesmith-region" ? "before" : "after"} the Gentlesmith region (bytes ${start}-${end}) stay untouched and are not adopted; take them over later by moving them into a draft section, then previewing.`);
}

function splitRefusal(): AdoptionRefusal {
  return new AdoptionRefusal("split-unmanaged",
    "Hand-written content is split around foreign managed regions; adopt supports one contiguous span before them.");
}

/** Adopted regions wrap the exact bytes: the open marker line, the bytes, and the
 * close marker on its own line (a newline is added only when the bytes lack one). */
export function wrapAdoptedBlock(body: string): string {
  return `${BLOCK_START}\n${body}${body.endsWith("\n") ? "" : "\n"}${BLOCK_END}`;
}

export function composeAdoptionFinal(span: AdoptionSpan, block: Uint8Array): Buffer {
  return Buffer.from(spliceGentlesmithBytes(span.remainder, inspectManagedRegionBytes(span.remainder), block, "prepend").bytes);
}

/** Adoption is two existing footprints composed: delete the selected unmarked span,
 * then prepend our region to what remains. No new write kind is involved. */
export function proveAdoptionFootprint(input: {
  identity: WriteFootprintIdentity; source: Uint8Array; final: Uint8Array; block: Uint8Array;
  evidence: readonly OwnershipEvidenceBatch[]; selectedByteConfirmationSha256?: string;
}): { status: "allow"; proofs: WriteFootprintProof[] } | { status: "block"; reason: string } {
  let span: AdoptionSpan;
  try { span = planAdoptionSpan(input.source); }
  catch (error) { return { status: "block", reason: error instanceof AdoptionRefusal ? `adoption-${error.code}` : "adoption-span-invalid" }; }
  if (!composeAdoptionFinal(span, input.block).equals(Buffer.from(input.final))) return { status: "block", reason: "adoption-composition-mismatch" };
  const operations: Array<{ source: Uint8Array; final: Uint8Array; intent: WriteFootprintIntent }> = [
    { source: input.source, final: span.remainder,
      intent: { kind: "manual-span-delete", selection: { kind: "unmarked", start: span.deleteStart, end: span.deleteEnd } } },
    { source: span.remainder, final: input.final, intent: { kind: "own-managed-splice", placement: "prepend", block: input.block } },
  ];
  const proofs: WriteFootprintProof[] = [];
  for (const operation of operations) {
    const base = { identity: input.identity, evidence: input.evidence, ...operation };
    const preview = proveWriteFootprint({ ...base, phase: "preview" });
    if (preview.status !== "allow") return preview;
    if (input.selectedByteConfirmationSha256 !== undefined) {
      const applied = proveWriteFootprint({ ...base, phase: "apply", reviewedProofSha256: preview.proof.sha256,
        selectedByteConfirmationSha256: operation.intent.kind === "manual-span-delete" ? input.selectedByteConfirmationSha256 : undefined });
      if (applied.status !== "allow") return applied;
    }
    proofs.push(preview.proof);
  }
  return { status: "allow", proofs };
}

export function buildAdoptionDraft(input: { adopted: Buffer; profileName: string; targetName: string; origin?: "gentlesmith-region" }): AdoptionDraft {
  const ranges = (input.origin === "gentlesmith-region" ? fragmentRanges(input.adopted) : undefined) ?? h2Ranges(input.adopted);

  const used = new Map<string, number>();
  const artifacts: AdoptionDraftArtifact[] = [];
  const files: AdoptionDraft["files"] = [];
  for (const range of ranges) {
    const label = range.fragment ?? range.heading;
    // Bounded so the ordinal-prefixed filename stays well under the 255-byte component limit.
    const base = label === undefined ? "preamble" : slugify(label).slice(0, 64).replace(/-+$/, "") || "section";
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    const name = count === 0 ? base : `${base}-${count + 1}`;
    const ref = `sections/${String(artifacts.length + 1).padStart(2, "0")}-${name}.md`;
    const frontmatter = stringifyYAML({ name, type: "context", privacy: "private",
      description: range.fragment !== undefined ? `Adopted verbatim: fragment ${range.fragment}`
        : range.heading === undefined ? "Adopted verbatim: text before the first H2 section" : `Adopted verbatim: ${range.heading}` });
    files.push({ ref, bytes: Buffer.concat([Buffer.from(`---\n${frontmatter}---\n`), input.adopted.subarray(range.start, range.end)]) });
    artifacts.push({ ref, name, ...(range.heading === undefined ? {} : { heading: range.heading }),
      ...(range.fragment === undefined ? {} : { fragment: range.fragment }), start: range.start, end: range.end });
  }
  const manifest = stringifyYAML({
    schemaVersion: 1,
    name: input.profileName,
    description: input.origin === "gentlesmith-region"
      ? `Adopted verbatim from the Gentlesmith region in the ${input.targetName} target destination.`
      : `Adopted verbatim from the ${input.targetName} target destination.`,
    artifacts: artifacts.map(({ ref }) => ({ ref })),
    targets: { [input.targetName]: { adapter: "markdown-managed-block" } },
    adoption: { render: "verbatim", sourceSha256: sha256(input.adopted), ...(input.origin ? { origin: input.origin } : {}) },
  });
  return { manifest, files, artifacts };
}

type DraftRange = { heading?: string; fragment?: string; start: number; end: number };

function h2Ranges(adopted: Buffer): DraftRange[] {
  const sections = findMarkdownH2ByteSections(adopted);
  const ranges: DraftRange[] = [];
  const firstStart = sections[0]?.start ?? adopted.length;
  if (firstStart > 0) ranges.push({ start: 0, end: firstStart });
  for (const section of sections) ranges.push({ heading: section.heading, start: section.start, end: section.end });
  return ranges;
}

/** Earlier Gentlesmith output marks each rendered fragment with its own line; one artifact per
 * fragment keeps that line inside it, so concatenating artifacts reproduces the bytes. Leading
 * blank lines join the first fragment instead of becoming an artifact of their own. */
function fragmentRanges(adopted: Buffer): DraftRange[] | undefined {
  const text = adopted.toString("utf8");
  const starts = [...text.matchAll(/^<!-- fragment: (\S[^\n]*?) -->$/gm)]
    .map(match => ({ fragment: match[1]!, start: Buffer.byteLength(text.slice(0, match.index)) }));
  if (starts.length === 0) return undefined;
  const ranges: DraftRange[] = [];
  if (starts[0]!.start > 0) {
    if (blank(adopted.subarray(0, starts[0]!.start))) starts[0]!.start = 0;
    else ranges.push({ start: 0, end: starts[0]!.start });
  }
  starts.forEach((entry, index) => ranges.push({ fragment: entry.fragment, start: entry.start, end: starts[index + 1]?.start ?? adopted.length }));
  return ranges;
}

export interface AdoptionEditHint {
  afterApplying: "nextAction";
  sections: Array<{ ref: string; heading?: string; fragment?: string; path: string }>;
  command: string;
  commandJson: string;
}

/** The route to change adopted content. A draft edited before the wrap is applied no longer
 * matches the destination bytes and its preview is refused, so this follows the wrap apply. */
export function adoptionEditHint(input: { directory: string; manifest: string; targetName: string;
  artifacts: readonly AdoptionDraftArtifact[] }): AdoptionEditHint {
  const command = `gentlesmith v1 preview --profile ${quote(input.manifest)} --target ${quote(input.targetName)}`;
  return {
    afterApplying: "nextAction",
    sections: input.artifacts.map(({ ref, heading, fragment }) => ({ ref, ...(heading === undefined ? {} : { heading }),
      ...(fragment === undefined ? {} : { fragment }), path: join(input.directory, ref) })),
    command,
    commandJson: `${command} --json`,
  };
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Removes a draft this run created, then each now-empty parent directory it created. */
export async function removeAdoptionDraft(outDir: string, createdParent?: string): Promise<void> {
  await rm(outDir, { recursive: true, force: true });
  if (!createdParent) return;
  for (let directory = dirname(outDir); ; directory = dirname(directory)) {
    try { await rmdir(directory); } catch { return; }
    if (directory === createdParent) return;
  }
}

export async function writeAdoptionDraft(outDir: string, draft: AdoptionDraft): Promise<{ manifestPath: string; reused: boolean; createdParent?: string }> {
  const createdParent = await mkdir(dirname(outDir), { recursive: true });
  const manifestPath = join(outDir, DRAFT_MANIFEST);
  try { await mkdir(outDir, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // The manifest pins the target and the adopted bytes' SHA-256, so an exact match means an
    // earlier adopt of the same bytes for the same target wrote it and nobody has edited it since.
    if (await holdsExactly(outDir, draft)) return { manifestPath, reused: true };
    throw new Error(`Draft directory already exists: ${outDir}; choose another --out.`);
  }
  try {
    await mkdir(join(outDir, "sections"));
    for (const file of draft.files) await writeFile(join(outDir, file.ref), file.bytes, { flag: "wx", mode: 0o600 });
    await writeFile(manifestPath, draft.manifest, { flag: "wx", mode: 0o600 });
  } catch (error) {
    // The exclusive mkdir above proves this run created outDir, so removing it is safe.
    await removeAdoptionDraft(outDir, createdParent);
    throw error;
  }
  return { manifestPath, reused: false, ...(createdParent ? { createdParent } : {}) };
}

const DRAFT_MANIFEST = "gentlesmith.profile.yaml";

async function holdsExactly(outDir: string, draft: AdoptionDraft): Promise<boolean> {
  const expected = new Map<string, Buffer | "dir">([[DRAFT_MANIFEST, Buffer.from(draft.manifest)], ["sections", "dir"]]);
  for (const file of draft.files) expected.set(file.ref, file.bytes);
  const seen = new Set<string>();
  const walk = async (relative: string): Promise<boolean> => {
    for (const name of await readdir(join(outDir, relative))) {
      const ref = relative ? `${relative}/${name}` : name;
      const want = expected.get(ref);
      const info = await lstat(join(outDir, ref));
      if (want === undefined) return false;
      seen.add(ref);
      if (want === "dir") {
        if (!info.isDirectory() || !await walk(ref)) return false;
      } else if (!info.isFile() || !(await readFile(join(outDir, ref))).equals(want)) return false;
    }
    return true;
  };
  try { return await walk("") && seen.size === expected.size; }
  catch { return false; }
}

function slugify(value: string): string {
  return value.trim().toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
