import { inspectManagedRegions } from "./managed-regions";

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
  const lines = source.map((line) => line.replace(/(`+)[^`]*?\1/g, ""));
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
  return lines.join("\n");
}
