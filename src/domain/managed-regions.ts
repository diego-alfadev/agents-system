import { Buffer } from "node:buffer";

export type ManagedOwner = "gentlesmith" | "gentle-ai" | "synaptic";
export type ManagedMarkerRole = "open" | "close";
export type ManagedSyntax = "gentlesmith-canonical" | "gentlesmith-legacy" | "gentle-ai" | "synaptic-document" | "synaptic-rules";
export type ManagedClassification = "unmanaged" | "gentlesmith-owned" | "foreign-only" | "mixed-safe" | "malformed";
export type ManagedDiagnosticCode =
  "duplicate-id" | "orphan-close" | "mismatched-close" | "crossing-close" |
  "cross-owner-nesting" | "non-gentle-ai-nesting" | "unclosed-region";

/** All offsets are zero-based and end-exclusive; line and column are one-based UTF-16 positions. */
export interface ManagedRange {
  utf16Start: number;
  utf16End: number;
  utf8Start: number;
  utf8End: number;
}

export interface ManagedMarker {
  owner: ManagedOwner;
  id: string;
  syntax: ManagedSyntax;
  role: ManagedMarkerRole;
  raw: string;
  range: ManagedRange;
  line: number;
  column: number;
}

export interface ManagedSpan {
  owner: ManagedOwner;
  id: string;
  syntax: ManagedSyntax;
  open: ManagedMarker;
  close: ManagedMarker;
  range: ManagedRange;
  depth: number;
}

export interface ManagedDiagnostic {
  code: ManagedDiagnosticCode;
  owner: ManagedOwner;
  id: string;
  role: ManagedMarkerRole;
  raw: string;
  utf16Offset: number;
  byteOffset: number;
  line: number;
  column: number;
  message: string;
}

export interface ManagedInspection {
  classification: ManagedClassification;
  markers: ManagedMarker[];
  spans: ManagedSpan[];
  topLevelSpans: ManagedSpan[];
  diagnostics: ManagedDiagnostic[];
}

export interface ImportProjection {
  markdown: string;
  excludedSpans: ManagedSpan[];
}

export type GentlesmithBlockPlacement = "prepend" | "append";

export interface SpliceResult {
  bytes: Uint8Array;
  changed: boolean;
}

interface MarkerGrammar {
  owner: ManagedOwner;
  syntax: ManagedSyntax;
  open: RegExp;
  close: RegExp;
  id: string | ((match: RegExpMatchArray) => string);
}

/** gentle-ai deletes or rewrites unpaired marker strings anywhere in a file it syncs,
 * so even a partial literal in prose is unsafe to adopt or emit. */
export function containsGentleAiMarkerLiteral(text: string): boolean {
  return text.includes("<!-- gentle-ai:") || text.includes("<!-- /gentle-ai:");
}

const GRAMMARS: readonly MarkerGrammar[] = [
  { owner: "gentlesmith", syntax: "gentlesmith-canonical", id: "gentlesmith:document",
    open: /<!-- gentle-ai-overlay:gentlesmith -->/, close: /<!-- \/gentle-ai-overlay:gentlesmith -->/ },
  { owner: "gentlesmith", syntax: "gentlesmith-legacy", id: "gentlesmith:document",
    open: /<!-- agents-system:start [^>]*-->/, close: /<!-- agents-system:end -->/ },
  { owner: "gentle-ai", syntax: "gentle-ai", id: (match) => `gentle-ai:${match[1]}`,
    open: /<!-- gentle-ai:([^\s>]+) -->/, close: /<!-- \/gentle-ai:([^\s>]+) -->/ },
  { owner: "synaptic", syntax: "synaptic-document", id: "synaptic:document",
    open: /<!-- BEGIN:SYNAPTIC -->/, close: /<!-- END:SYNAPTIC -->/ },
  { owner: "synaptic", syntax: "synaptic-rules", id: "synaptic:rules",
    open: /<!-- BEGIN:SYNAPTIC-RULES -->/, close: /<!-- END:SYNAPTIC-RULES -->/ },
];

const GENTLE_AI_SHARED_CLOSES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["gentle-ai:pi-codegraph", new Set([
    "gentle-ai:pi-codegraph-tool",
    "gentle-ai:pi-codegraph-guidance",
  ])],
]);

const SPLICE_SEPARATOR = Uint8Array.of(0x0a, 0x0a);

export function inspectManagedRegions(source: string): ManagedInspection {
  const markers = tokenize(source);
  const diagnostics: ManagedDiagnostic[] = [];
  const spans: ManagedSpan[] = [];
  const stack: Array<{ marker: ManagedMarker; depth: number }> = [];
  const seenIds = new Set<string>();

  for (const marker of markers) {
    if (marker.role === "open") {
      if (seenIds.has(marker.id)) {
        diagnostics.push(toDiagnostic("duplicate-id", marker, `Duplicate managed region "${marker.id}".`));
      }
      seenIds.add(marker.id);

      const parent = stack.at(-1)?.marker;
      if (parent && (parent.owner !== "gentle-ai" || marker.owner !== "gentle-ai")) {
        const code = parent.owner === marker.owner ? "non-gentle-ai-nesting" : "cross-owner-nesting";
        diagnostics.push(toDiagnostic(code, marker, `Managed region "${marker.id}" cannot nest inside "${parent.id}".`));
      }
      stack.push({ marker, depth: stack.length });
      continue;
    }

    const current = stack.at(-1);
    if (!current) {
      diagnostics.push(toDiagnostic("orphan-close", marker, `Closing marker "${marker.id}" has no opener.`));
      continue;
    }
    if (sameRegion(current.marker, marker)) {
      stack.pop();
      spans.push(toSpan(current, marker));
      continue;
    }

    const matchingIndex = stack.findLastIndex(({ marker: open }) => sameRegion(open, marker));
    if (matchingIndex >= 0) {
      diagnostics.push(toDiagnostic("crossing-close", marker, `Closing marker "${marker.id}" crosses "${current.marker.id}".`));
      stack.splice(matchingIndex, 1);
    } else {
      diagnostics.push(toDiagnostic("mismatched-close", marker, `Closing marker "${marker.id}" does not match "${current.marker.id}".`));
      if (current.marker.id === marker.id) stack.pop();
    }
  }

  for (const { marker } of stack) {
    diagnostics.push(toDiagnostic("unclosed-region", marker, `Managed region "${marker.id}" is not closed.`));
  }
  spans.sort((a, b) => a.range.utf16Start - b.range.utf16Start);
  diagnostics.sort((a, b) => a.byteOffset - b.byteOffset || a.code.localeCompare(b.code));
  const topLevelSpans = spans.filter(({ depth }) => depth === 0);

  return {
    classification: classify(source, markers, spans, topLevelSpans, diagnostics),
    markers,
    spans,
    topLevelSpans,
    diagnostics,
  };
}

/** Inspect the existing ASCII marker grammar without decoding opaque body bytes.
 * One Latin-1 code unit represents one source byte; only byte ranges are consumed
 * by byte writers. This projection is never re-encoded into document content. */
export function inspectManagedRegionBytes(source: Uint8Array): ManagedInspection {
  const inspected = inspectManagedRegions(Buffer.from(source).toString("latin1"));
  // Bodies may be opaque, but marker tokens retain their existing valid encoding
  // and grammar. Decode tokens only; never decode/re-encode surrounding bytes.
  for (const marker of inspected.markers) {
    try {
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        source.subarray(marker.range.utf16Start, marker.range.utf16End));
      const parsed = inspectManagedRegions(raw).markers;
      if (parsed.length !== 1 || parsed[0]!.raw !== raw || parsed[0]!.owner !== marker.owner
        || parsed[0]!.syntax !== marker.syntax || parsed[0]!.role !== marker.role) {
        inspected.classification = "malformed";
      } else { marker.raw = raw; marker.id = parsed[0]!.id; }
    } catch { inspected.classification = "malformed"; }
  }
  for (const span of inspected.spans) span.id = span.open.id;
  for (const range of [...inspected.markers.map(marker => marker.range), ...inspected.spans.map(span => span.range)]) {
    range.utf8Start = range.utf16Start;
    range.utf8End = range.utf16End;
  }
  for (const diagnostic of inspected.diagnostics) diagnostic.byteOffset = diagnostic.utf16Offset;
  return inspected;
}

export function projectImportableMarkdown(
  source: string,
  inspection: ManagedInspection = inspectManagedRegions(source),
): ImportProjection {
  if (inspection.classification === "malformed") {
    const details = inspection.diagnostics
      .map(({ code, line, column }) => `${code} at ${line}:${column}`)
      .join(", ");
    throw new Error(`Cannot project malformed managed regions: ${details}`);
  }

  let cursor = 0;
  let markdown = "";
  for (const span of inspection.topLevelSpans) {
    markdown += source.slice(cursor, span.range.utf16Start);
    cursor = span.range.utf16End;
  }
  markdown += source.slice(cursor);

  return { markdown, excludedSpans: [...inspection.topLevelSpans] };
}

export function spliceGentlesmithBytes(
  source: Uint8Array,
  inspection: ManagedInspection,
  block: Uint8Array,
  placement: GentlesmithBlockPlacement,
): SpliceResult {
  if (inspection.classification === "malformed") {
    throw new Error("Cannot splice malformed managed regions.");
  }

  const gentlesmithSpans = inspection.spans.filter(({ owner }) => owner === "gentlesmith");
  if (gentlesmithSpans.length > 1) {
    throw new Error("Cannot splice more than one Gentlesmith managed region.");
  }

  const span = gentlesmithSpans[0];
  let bytes: Uint8Array;
  if (span) {
    assertMarkerMatchesBytes(source, span.open);
    assertMarkerMatchesBytes(source, span.close);
    bytes = concatBytes(
      source.subarray(0, span.range.utf8Start),
      block,
      source.subarray(span.range.utf8End),
    );
  } else if (block.byteLength === 0) {
    bytes = source.slice();
  } else if (source.byteLength === 0) {
    bytes = block.slice();
  } else if (placement === "prepend") {
    bytes = concatBytes(block, SPLICE_SEPARATOR, source);
  } else {
    bytes = concatBytes(source, SPLICE_SEPARATOR, block);
  }

  return { bytes, changed: !equalBytes(source, bytes) };
}

export function assertMarkerFreePayload(payload: string, context: string): void {
  const marker = tokenize(payload)[0];
  if (!marker) return;

  throw new Error(
    `${context}: rendered payload contains ownership marker ${JSON.stringify(marker.raw)} at ${marker.line}:${marker.column}.`,
  );
}

function tokenize(source: string): ManagedMarker[] {
  const markers: ManagedMarker[] = [];
  for (const grammar of GRAMMARS) {
    for (const role of ["open", "close"] as const) {
      for (const match of source.matchAll(new RegExp(grammar[role].source, "g"))) {
        const utf16Start = match.index;
        const raw = match[0];
        const utf16End = utf16Start + raw.length;
        const { line, column } = locate(source, utf16Start);
        const utf8Start = Buffer.byteLength(source.slice(0, utf16Start));
        markers.push({
          owner: grammar.owner,
          syntax: grammar.syntax,
          id: typeof grammar.id === "string" ? grammar.id : grammar.id(match),
          role,
          raw,
          range: { utf16Start, utf16End, utf8Start, utf8End: utf8Start + Buffer.byteLength(raw) },
          line,
          column,
        });
      }
    }
  }
  return markers.toSorted((a, b) => a.range.utf16Start - b.range.utf16Start);
}

function sameRegion(open: ManagedMarker, close: ManagedMarker): boolean {
  if (open.syntax !== close.syntax) return false;
  if (open.id === close.id) return true;
  return open.syntax === "gentle-ai"
    && GENTLE_AI_SHARED_CLOSES.get(close.id)?.has(open.id) === true;
}

function assertMarkerMatchesBytes(source: Uint8Array, marker: ManagedMarker): void {
  const expected = Buffer.from(marker.raw, "utf8");
  const actual = source.subarray(marker.range.utf8Start, marker.range.utf8End);
  if (!equalBytes(actual, expected)) {
    throw new Error(`Managed inspection does not match source bytes at offset ${marker.range.utf8Start}.`);
  }
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function toSpan(open: { marker: ManagedMarker; depth: number }, close: ManagedMarker): ManagedSpan {
  return {
    owner: open.marker.owner,
    id: open.marker.id,
    syntax: open.marker.syntax,
    open: open.marker,
    close,
    depth: open.depth,
    range: {
      utf16Start: open.marker.range.utf16Start,
      utf16End: close.range.utf16End,
      utf8Start: open.marker.range.utf8Start,
      utf8End: close.range.utf8End,
    },
  };
}

function toDiagnostic(code: ManagedDiagnosticCode, marker: ManagedMarker, message: string): ManagedDiagnostic {
  return {
    code,
    owner: marker.owner,
    id: marker.id,
    role: marker.role,
    raw: marker.raw,
    utf16Offset: marker.range.utf16Start,
    byteOffset: marker.range.utf8Start,
    line: marker.line,
    column: marker.column,
    message,
  };
}

function locate(source: string, utf16Offset: number): { line: number; column: number } {
  const prefix = source.slice(0, utf16Offset);
  const line = 1 + (prefix.match(/\n/g)?.length ?? 0);
  return { line, column: utf16Offset - prefix.lastIndexOf("\n") };
}

function classify(
  source: string,
  markers: ManagedMarker[],
  spans: ManagedSpan[],
  topLevelSpans: ManagedSpan[],
  diagnostics: ManagedDiagnostic[],
): ManagedClassification {
  if (diagnostics.length > 0) return "malformed";
  if (spans.some(({ owner }) => owner === "gentlesmith")) return "gentlesmith-owned";
  if (markers.length === 0) return "unmanaged";

  let cursor = 0;
  for (const span of topLevelSpans) {
    if (source.slice(cursor, span.range.utf16Start).trim()) return "mixed-safe";
    cursor = span.range.utf16End;
  }
  return source.slice(cursor).trim() ? "mixed-safe" : "foreign-only";
}
