import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stringify as stringifyYAML } from "yaml";
import {
  BLOCK_END, BLOCK_START, loadInstalledTarget, resolveUserPath, targetRegistrationReviewCommand,
  type NamedTarget, type RuntimePaths,
} from "../../bin/runtime";
import { containsGentleAiMarkerLiteral, inspectManagedRegionBytes, spliceGentlesmithBytes } from "../domain/managed-regions";
import { findMarkdownH2ByteSections } from "../domain/markdown-h2-sections";
import type { OwnershipEvidenceBatch } from "../domain/ownership";
import { readTargetRegistration } from "./target-registration";
import { proveWriteFootprint, type WriteFootprintIdentity, type WriteFootprintIntent, type WriteFootprintProof } from "../domain/write-footprint";

export type AdoptionRefusalCode =
  | "empty" | "not-utf8" | "byte-order-mark" | "malformed-markers" | "gentlesmith-region-present"
  | "split-unmanaged" | "nothing-unmanaged" | "foreign-marker-literal";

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
  const keepsSeparator = spans.length > 0 && prefix.length >= 2 && prefix[prefix.length - 1] === 0x0a && prefix[prefix.length - 2] === 0x0a;
  const adopted = Buffer.from(keepsSeparator ? prefix.subarray(0, prefix.length - 1) : prefix);
  return { deleteStart: 0, deleteEnd: prefixEnd, adopted, remainder: Buffer.from(bytes.subarray(prefixEnd)),
    adoptedSha256: sha256(adopted), selectedSha256: sha256(prefix) };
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

export function buildAdoptionDraft(input: { adopted: Buffer; profileName: string; targetName: string }): AdoptionDraft {
  const sections = findMarkdownH2ByteSections(input.adopted);
  const ranges: Array<{ heading?: string; start: number; end: number }> = [];
  const firstStart = sections[0]?.start ?? input.adopted.length;
  if (firstStart > 0) ranges.push({ start: 0, end: firstStart });
  for (const section of sections) ranges.push({ heading: section.heading, start: section.start, end: section.end });

  const used = new Map<string, number>();
  const artifacts: AdoptionDraftArtifact[] = [];
  const files: AdoptionDraft["files"] = [];
  for (const range of ranges) {
    const base = range.heading === undefined ? "preamble" : slugify(range.heading) || "section";
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    const name = count === 0 ? base : `${base}-${count + 1}`;
    const ref = `sections/${String(artifacts.length + 1).padStart(2, "0")}-${name}.md`;
    const frontmatter = stringifyYAML({ name, type: "context", privacy: "private",
      description: range.heading === undefined ? "Adopted verbatim: text before the first H2 section" : `Adopted verbatim: ${range.heading}` });
    files.push({ ref, bytes: Buffer.concat([Buffer.from(`---\n${frontmatter}---\n`), input.adopted.subarray(range.start, range.end)]) });
    artifacts.push({ ref, name, ...(range.heading === undefined ? {} : { heading: range.heading }), start: range.start, end: range.end });
  }
  const manifest = stringifyYAML({
    schemaVersion: 1,
    name: input.profileName,
    description: `Adopted verbatim from the ${input.targetName} target destination.`,
    artifacts: artifacts.map(({ ref }) => ({ ref })),
    targets: { [input.targetName]: { adapter: "markdown-managed-block" } },
    adoption: { render: "verbatim", sourceSha256: sha256(input.adopted) },
  });
  return { manifest, files, artifacts };
}

export interface AdoptionEditHint {
  afterApplying: "nextAction";
  sections: Array<{ ref: string; heading?: string; path: string }>;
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
    sections: input.artifacts.map(({ ref, heading }) => ({ ref, ...(heading === undefined ? {} : { heading }), path: join(input.directory, ref) })),
    command,
    commandJson: `${command} --json`,
  };
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export async function writeAdoptionDraft(outDir: string, draft: AdoptionDraft): Promise<{ manifestPath: string; reused: boolean }> {
  await mkdir(dirname(outDir), { recursive: true });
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
    await rm(outDir, { recursive: true, force: true });
    throw error;
  }
  return { manifestPath, reused: false };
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
