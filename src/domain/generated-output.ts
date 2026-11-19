import { inspectManagedRegions } from "./managed-regions";

/** Whole-line markers only: prose that mentions a marker inline is hand-written content. */
export const GENERATED_OUTPUT_MARKER_LINES = [
  /^[ \t]*<!-- \/?gentle-ai-overlay:gentlesmith -->[ \t]*\r?$/m,
  /^[ \t]*<!-- fragment: [^\n]*-->[ \t]*\r?$/m,
  /^[ \t]*agent\.gentlesmith-[A-Za-z0-9_-]+[ \t]*\r?$/m,
] as const;

export function isGeneratedAgentOutput(raw: string): boolean {
  const inspection = inspectManagedRegions(raw);
  return inspection.markers.some(({ owner }) => owner === "gentlesmith") ||
    GENERATED_OUTPUT_MARKER_LINES.some((marker) => marker.test(raw));
}
