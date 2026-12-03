import { inspectManagedRegionBytes, inspectManagedRegions, type ManagedSyntax } from "./managed-regions";

/** Real markers are HTML comments, anywhere on a line and with any internal spacing.
 * Inline code spans and fenced blocks quote markers as documentation, so they are
 * blanked before any check; a bare identifier counts only on its own line. */
export const GENERATED_OUTPUT_MARKERS = [
  /<!--\s*\/?\s*gentle-ai-overlay:gentlesmith\s*-->/,
  /<!--\s*fragment:\s*\S[^\n]*?-->/,
  /^[ \t]*agent\.gentlesmith-[A-Za-z0-9_-]+[ \t]*\r?$/m,
] as const;

export function isGeneratedAgentOutput(raw: string): boolean {
  const unquoted = withoutCode(raw);
  return inspectManagedRegions(unquoted).markers.some(({ owner }) => owner === "gentlesmith") ||
    GENERATED_OUTPUT_MARKERS.some((marker) => marker.test(unquoted));
}

function withoutCode(raw: string): string {
  const source = raw.split("\n");
  const lines = [...source];
  let open: { marker: string; line: number } | undefined;
  source.forEach((line, index) => {
    const marker = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!open) {
      if (marker) open = { marker, line: index };
      return;
    }
    if (marker && marker[0] === open.marker[0] && marker.length >= open.marker.length && line.trim() === marker) {
      lines.fill("", open.line, index + 1);
      open = undefined;
    }
  });
  // An unclosed fence is not trusted to hide markers that follow it.
  return withoutCodeSpans(lines.join("\n"));
}

/** CommonMark precedence: whichever of a code span or an HTML comment starts first wins.
 * A span closes on a backtick run of the same length, may cross a line break but not a
 * blank line, and is blanked except for its newlines so line-anchored markers keep lines.
 * Outside a span a backslash-escaped backtick is literal and cannot open one. */
function withoutCodeSpans(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    if (text.startsWith("<!--", index)) {
      const end = text.indexOf("-->", index + 4);
      if (end >= 0) {
        out += text.slice(index, end + 3);
        index = end + 3;
        continue;
      }
    }
    if (text[index] === "\\" && (text[index + 1] === "`" || text[index + 1] === "\\")) {
      out += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (text[index] !== "`") {
      out += text[index++];
      continue;
    }
    let runEnd = index;
    while (text[runEnd] === "`") runEnd++;
    const close = closingRun(text, runEnd, runEnd - index);
    if (close === undefined) {
      out += text.slice(index, runEnd);
      index = runEnd;
      continue;
    }
    out += text.slice(index, close).replace(/[^\n]/g, "");
    index = close;
  }
  return out;
}

function closingRun(text: string, from: number, length: number): number | undefined {
  let cursor = from;
  while (cursor < text.length) {
    if (text[cursor] === "\n") {
      const next = text.indexOf("\n", cursor + 1);
      if (text.slice(cursor + 1, next < 0 ? text.length : next).trim() === "") return undefined;
    }
    if (text[cursor] !== "`") { cursor++; continue; }
    let end = cursor;
    while (text[end] === "`") end++;
    if (end - cursor === length) return end;
    cursor = end;
  }
  return undefined;
}

export type OwnRegionInteriorRefusal =
  "malformed-markers" | "multiple-gentlesmith-regions" | "no-gentlesmith-region" | "region-layout" | "empty";

export interface OwnRegionInterior {
  /** Byte range of the region including both marker lines' markers. */
  regionStart: number;
  regionEnd: number;
  /** Byte range read as a source: after the open marker's newline, up to the close marker. */
  start: number;
  end: number;
  syntax: ManagedSyntax;
}

/** The single exception to "generated output is never a source": the interior of exactly one
 * well-formed Gentlesmith region, which only Gentlesmith wrote. Foreign regions and every byte
 * outside our region stay excluded; callers bind what they read to its sha256. */
export function locateOwnRegionInterior(source: Uint8Array): OwnRegionInterior | { refusal: OwnRegionInteriorRefusal; detail: string } {
  const inspection = inspectManagedRegionBytes(source);
  const own = inspection.markers.filter(({ owner, role }) => owner === "gentlesmith" && role === "open");
  if (own.length > 1) return { refusal: "multiple-gentlesmith-regions", detail: `${own.length} Gentlesmith region openers` };
  if (inspection.classification === "malformed" || inspection.diagnostics.length > 0) {
    return { refusal: "malformed-markers", detail: inspection.diagnostics.map(({ code, line, column }) => `${code} at ${line}:${column}`).join(", ") };
  }
  const span = inspection.spans.find(({ owner }) => owner === "gentlesmith");
  if (!span) return { refusal: "no-gentlesmith-region", detail: "no Gentlesmith region" };
  const start = span.open.range.utf8End + 1;
  const end = span.close.range.utf8Start;
  const openStart = span.open.range.utf8Start, closeEnd = span.close.range.utf8End;
  const ownLines = (openStart === 0 || source[openStart - 1] === 0x0a)
    && (closeEnd === source.length || source[closeEnd] === 0x0a || (source[closeEnd] === 0x0d && source[closeEnd + 1] === 0x0a));
  if (!ownLines || source[span.open.range.utf8End] !== 0x0a || end < start || (end > start && source[end - 1] !== 0x0a)) {
    return { refusal: "region-layout", detail: "marker lines must each end or start a line" };
  }
  if (Buffer.from(source.subarray(start, end)).toString("utf8").trim().length === 0) {
    return { refusal: "empty", detail: "the Gentlesmith region is empty" };
  }
  return { regionStart: span.range.utf8Start, regionEnd: span.range.utf8End, start, end, syntax: span.syntax };
}
