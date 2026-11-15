import { inspectManagedRegions } from "./managed-regions";

export const GENERATED_OUTPUT_MARKERS = [
  "gentle-ai-overlay:gentlesmith",
  "<!-- fragment:",
  "agent.gentlesmith-",
] as const;

export function isGeneratedAgentOutput(raw: string): boolean {
  const inspection = inspectManagedRegions(raw);
  return inspection.markers.some(({ owner }) => owner === "gentlesmith") ||
    GENERATED_OUTPUT_MARKERS.some((marker) => raw.includes(marker));
}
