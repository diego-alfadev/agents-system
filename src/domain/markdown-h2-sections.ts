export interface MarkdownH2Section {
  heading: string;
  normalizedHeading: string;
  start: number;
  end: number;
}

export interface MarkdownH2ByteSection extends MarkdownH2Section {}

export interface MarkdownProtectedRange {
  start: number;
  end: number;
}

export interface RetiredMarkdownH2Section extends MarkdownH2Section {
  requestedHeading: string;
}

export interface RetiredMarkdownH2ByteSection extends MarkdownH2ByteSection {
  requestedHeading: string;
}

export interface RetireMarkdownH2SectionsResult {
  content: string;
  retiredSections: RetiredMarkdownH2Section[];
}

export interface RetireMarkdownH2ByteSectionsResult {
  content: Buffer;
  retiredSections: RetiredMarkdownH2ByteSection[];
}

export function findMarkdownH2Sections(content: string): MarkdownH2Section[] {
  const bytes = Buffer.from(content, "utf8");
  return findMarkdownH2ByteSections(bytes).map((section) => ({
    heading: section.heading,
    normalizedHeading: section.normalizedHeading,
    start: bytes.subarray(0, section.start).toString("utf8").length,
    end: bytes.subarray(0, section.end).toString("utf8").length,
  }));
}

export function findMarkdownH2ByteSections(content: Uint8Array): MarkdownH2ByteSection[] {
  const bytes = Buffer.from(content);
  const headings: Array<{ heading: string; normalizedHeading: string; start: number }> = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let lineStart = 0;
  let fence: { marker: number; length: number } | undefined;

  while (lineStart < bytes.length) {
    const newline = bytes.indexOf(0x0a, lineStart);
    const nextLine = newline < 0 ? bytes.length : newline + 1;
    let lineEnd = newline < 0 ? bytes.length : newline;
    if (lineEnd > lineStart && bytes[lineEnd - 1] === 0x0d) lineEnd -= 1;
    const line = bytes.subarray(lineStart, lineEnd);
    const fenceRun = readFenceRun(line);
    if (fenceRun) {
      if (!fence) {
        fence = fenceRun;
      } else if (
        fence.marker === fenceRun.marker &&
        fenceRun.length >= fence.length &&
        isAsciiWhitespaceOnly(line.subarray(fenceRun.end))
      ) {
        fence = undefined;
      }
    } else if (!fence) {
      const headingStart = readH2HeadingStart(line);
      if (headingStart !== undefined) {
        let heading: string;
        try {
          heading = decoder.decode(line.subarray(headingStart));
        } catch {
          throw new Error("Markdown H2 heading is not valid UTF-8; exact retirement mapping is unsupported.");
        }
        headings.push({
          heading,
          normalizedHeading: normalizeMarkdownH2Heading(heading),
          start: lineStart,
        });
      }
    }
    lineStart = nextLine;
  }

  return headings.map((heading, index) => ({
    ...heading,
    end: headings[index + 1]?.start ?? bytes.length,
  }));
}

export function normalizeMarkdownH2Heading(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function retireMarkdownH2Sections(input: {
  content: string;
  requestedHeadings: readonly string[];
  protectedRanges?: readonly MarkdownProtectedRange[];
}): RetireMarkdownH2SectionsResult {
  if (input.requestedHeadings.length === 0) {
    return { content: input.content, retiredSections: [] };
  }

  const selected = selectRetirementSections(
    findMarkdownH2Sections(input.content),
    input.requestedHeadings,
    input.protectedRanges,
  );
  const retained: string[] = [];
  let cursor = 0;
  for (const section of selected) {
    retained.push(input.content.slice(cursor, section.start));
    cursor = section.end;
  }
  retained.push(input.content.slice(cursor));

  return { content: retained.join(""), retiredSections: selected };
}

export function retireMarkdownH2ByteSections(input: {
  content: Uint8Array;
  requestedHeadings: readonly string[];
  protectedRanges?: readonly MarkdownProtectedRange[];
}): RetireMarkdownH2ByteSectionsResult {
  const bytes = Buffer.from(input.content);
  if (input.requestedHeadings.length === 0) {
    return { content: bytes, retiredSections: [] };
  }
  const selected = selectRetirementSections(
    findMarkdownH2ByteSections(bytes),
    input.requestedHeadings,
    input.protectedRanges,
  );
  const retained: Buffer[] = [];
  let cursor = 0;
  for (const section of selected) {
    retained.push(bytes.subarray(cursor, section.start));
    cursor = section.end;
  }
  retained.push(bytes.subarray(cursor));
  return { content: Buffer.concat(retained), retiredSections: selected };
}

function selectRetirementSections<Section extends MarkdownH2Section>(
  sections: readonly Section[],
  requestedHeadings: readonly string[],
  protectedRanges: readonly MarkdownProtectedRange[] = [],
): Array<Section & { requestedHeading: string }> {
  const requestedByNormalized = new Map<string, string>();
  const selected: Array<Section & { requestedHeading: string }> = [];
  for (const requestedHeading of requestedHeadings) {
    const normalized = normalizeMarkdownH2Heading(requestedHeading);
    if (!normalized) throw new Error("Retirement heading must not be empty.");
    if (requestedByNormalized.has(normalized)) {
      throw new Error(`Retirement heading "${requestedHeading}" was requested more than once.`);
    }
    requestedByNormalized.set(normalized, requestedHeading);
    const matches = sections.filter((section) => section.normalizedHeading === normalized);
    if (matches.length === 0) {
      throw new Error(`Retirement heading "${requestedHeading}" has no matching H2 section.`);
    }
    if (matches.length !== 1) {
      throw new Error(`Retirement heading "${requestedHeading}" has multiple matching H2 sections.`);
    }
    const match = matches[0]!;
    if (protectedRanges.some((range) => rangesOverlap(match, range))) {
      throw new Error(`Retirement section "${match.heading}" overlaps a managed region or marker.`);
    }
    selected.push({ ...match, requestedHeading });
  }
  return selected.sort((left, right) => left.start - right.start);
}

function readFenceRun(line: Uint8Array): { marker: number; length: number; end: number } | undefined {
  let offset = 0;
  while (offset < line.length && isAsciiWhitespace(line[offset]!)) offset += 1;
  const marker = line[offset];
  if (marker !== 0x60 && marker !== 0x7e) return undefined;
  let end = offset;
  while (end < line.length && line[end] === marker) end += 1;
  const length = end - offset;
  return length >= 3 ? { marker, length, end } : undefined;
}

function readH2HeadingStart(line: Uint8Array): number | undefined {
  if (line[0] !== 0x23 || line[1] !== 0x23 || !isAsciiWhitespace(line[2])) return undefined;
  let offset = 3;
  while (offset < line.length && isAsciiWhitespace(line[offset]!)) offset += 1;
  return offset < line.length ? offset : undefined;
}

function isAsciiWhitespaceOnly(content: Uint8Array): boolean {
  return content.every(isAsciiWhitespace);
}

function isAsciiWhitespace(value: number | undefined): boolean {
  return value === 0x20 || value === 0x09 || value === 0x0b || value === 0x0c || value === 0x0d;
}

function rangesOverlap(
  left: Pick<MarkdownH2Section, "start" | "end">,
  right: MarkdownProtectedRange,
): boolean {
  return left.start < right.end && right.start < left.end;
}
