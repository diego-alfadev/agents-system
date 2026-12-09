import { inspectManagedRegionBytes, type ManagedDiagnostic, type ManagedInspection, type ManagedOwner } from "./managed-regions";

export type BlockOwner = ManagedOwner | "user" | "unknown";
export type BlockCap = "inside" | "partial" | "beyond";
export type BlockDiagnostic = ManagedDiagnostic["code"] | "undecodable-marker";

export const BLOCK_OWNERS: readonly BlockOwner[] = ["user", "gentlesmith", "gentle-ai", "synaptic", "unknown"];

/** startByte is zero-based; startLine and endLine are one-based and inclusive. */
export interface OwnedBlock {
  owner: BlockOwner;
  id?: string;
  diagnostic?: BlockDiagnostic;
  startByte: number;
  bytes: number;
  startLine: number;
  endLine: number;
  cap?: BlockCap;
}

interface Interval {
  start: number;
  end: number;
  owner: BlockOwner;
  id?: string;
  diagnostic?: BlockDiagnostic;
}

export function attributeBlocks(bytes: Uint8Array, options: { loadedBytes?: number } = {}): OwnedBlock[] {
  if (bytes.byteLength === 0) return [];
  const inspection = inspectManagedRegionBytes(bytes);
  const unknown = inspection.classification === "malformed" && inspection.diagnostics.length === 0
    ? [{ start: 0, end: bytes.byteLength, owner: "unknown" as const, diagnostic: "undecodable-marker" as const }]
    : unattributable(inspection, bytes.byteLength);
  const managed: Interval[] = inspection.topLevelSpans
    .filter((span) => !unknown.some((interval) => overlaps(interval, span.range.utf8Start, span.range.utf8End)))
    .map((span) => ({ start: span.range.utf8Start, end: span.range.utf8End, owner: span.owner, id: span.id }));

  const segments: Interval[] = [];
  let cursor = 0;
  for (const interval of [...unknown, ...managed].sort((a, b) => a.start - b.start)) {
    if (interval.start > cursor) segments.push({ start: cursor, end: interval.start, owner: "user" });
    segments.push(interval);
    cursor = interval.end;
  }
  if (cursor < bytes.byteLength) segments.push({ start: cursor, end: bytes.byteLength, owner: "user" });
  return toBlocks(segments, bytes, options.loadedBytes);
}

export function loadedBytesByOwner(blocks: OwnedBlock[], loadedBytes?: number): Record<BlockOwner, number> {
  const totals = Object.fromEntries(BLOCK_OWNERS.map((owner) => [owner, 0])) as Record<BlockOwner, number>;
  for (const block of blocks) {
    const kept = loadedBytes === undefined ? block.bytes : Math.min(block.bytes, Math.max(0, loadedBytes - block.startByte));
    totals[block.owner] += kept;
  }
  return totals;
}

/** A diagnostic seeds an interval; any region overlapping it is pulled in until the set is stable,
 * so a malformed marker never leaves part of a region attributed to its owner. */
function unattributable(inspection: ManagedInspection, size: number): Interval[] {
  let intervals: Interval[] = inspection.diagnostics.map((diagnostic) => {
    const marker = inspection.markers.find((item) => item.range.utf8Start === diagnostic.byteOffset && item.role === diagnostic.role)!;
    const seed = { owner: "unknown" as const, diagnostic: diagnostic.code, start: marker.range.utf8Start, end: marker.range.utf8End };
    if (diagnostic.code === "unclosed-region") return { ...seed, end: size };
    if (diagnostic.code === "crossing-close" || diagnostic.code === "mismatched-close") {
      const opener = inspection.markers.findLast((item) => item.role === "open" && item.id === marker.id && item.range.utf8Start < seed.start);
      return opener ? { ...seed, start: opener.range.utf8Start } : seed;
    }
    if (diagnostic.code === "orphan-close") return seed;
    const span = inspection.spans.find((item) => item.open === marker);
    return span ? { ...seed, start: span.range.utf8Start, end: span.range.utf8End } : seed;
  });

  for (let changed = true; changed;) {
    changed = false;
    for (const interval of intervals) {
      for (const span of inspection.spans) {
        const { utf8Start: start, utf8End: end } = span.range;
        if (overlaps(interval, start, end) && (start < interval.start || end > interval.end)) {
          interval.start = Math.min(interval.start, start);
          interval.end = Math.max(interval.end, end);
          changed = true;
        }
      }
    }
    intervals = merge(intervals);
  }
  return intervals;
}

function merge(intervals: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const interval of [...intervals].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && interval.start < last.end) last.end = Math.max(last.end, interval.end);
    else out.push({ ...interval });
  }
  return out;
}

function overlaps(interval: Interval, start: number, end: number): boolean {
  return start < interval.end && interval.start < end;
}

function toBlocks(segments: Interval[], bytes: Uint8Array, loadedBytes?: number): OwnedBlock[] {
  let line = 1;
  let position = 0;
  const lineAt = (offset: number): number => {
    for (; position < offset; position++) if (bytes[position] === 0x0a) line++;
    return line;
  };
  return segments.map(({ start, end, owner, id, diagnostic }) => {
    const block: OwnedBlock = { owner, startByte: start, bytes: end - start, startLine: lineAt(start), endLine: lineAt(end - 1) };
    if (id) block.id = id;
    if (diagnostic) block.diagnostic = diagnostic;
    if (loadedBytes !== undefined) block.cap = end <= loadedBytes ? "inside" : start >= loadedBytes ? "beyond" : "partial";
    return block;
  });
}
