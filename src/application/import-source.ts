import { readStableImportSource } from "../adapters/import-source-file";
import { isGeneratedAgentOutput } from "../domain/generated-output";
import { inspectManagedRegions } from "../domain/managed-regions";
import type { OwnershipClaim } from "../domain/ownership";
import type { ImportSourceSnapshot } from "../adapters/import-source-file";
import type { ScanSetupResult } from "./scan-setup";

export interface AssertImportableSourceInput {
  scan: ScanSetupResult;
  sourcePath: string;
  force?: boolean;
}

export interface ImportSourceInspection {
  disposition: "safe" | "generated" | "foreign-only";
  snapshot: ImportSourceSnapshot;
  claim?: OwnershipClaim;
}

export async function inspectImportableSource(
  input: Omit<AssertImportableSourceInput, "force">,
): Promise<ImportSourceInspection> {
  const candidate = input.scan.candidates.find(({ path }) => path === input.sourcePath);
  const { content, snapshot } = await readStableImportSource(input.sourcePath);
  const inspection = inspectManagedRegions(content);
  if (inspection.classification === "malformed") {
    const details = inspection.diagnostics
      .map(({ code, line, column }) => `${code} at ${line}:${column}`)
      .join(", ");
    throw new Error([
      `Refusing to import malformed managed regions: ${input.sourcePath}`,
      details,
      "Ownership overrides cannot bypass malformed marker rejection.",
    ].join("\n"));
  }
  const disposition = inspection.classification === "foreign-only"
    ? "foreign-only"
    : inspection.classification === "gentlesmith-owned"
      || candidate?.kind === "generated" || isGeneratedAgentOutput(content)
      ? "generated"
      : "safe";
  if (disposition === "safe") return { disposition, snapshot };
  return {
    disposition,
    snapshot,
    claim: {
      claimId: `import-source:${snapshot.sha256.slice(0, 16)}`,
      ownerId: disposition === "generated" ? "external:generated-output" : "external:managed-output",
      resourceId: input.sourcePath,
      ancestorResourceIds: [],
      mode: "whole-file",
    },
  };
}

export async function assertImportableSource(input: AssertImportableSourceInput): Promise<void> {
  const inspection = await inspectImportableSource(input);
  if (inspection.disposition === "safe" || input.force) return;
  if (inspection.disposition === "foreign-only") {
    throw new Error([
      `Refusing to import foreign-only managed agent output: ${input.sourcePath}`,
      "The file contains no importable human content outside gentle-ai or Synaptic regions.",
      `Use an audited ownership override for claim ${inspection.claim!.claimId}; managed regions remain excluded.`,
    ].join("\n"));
  }
  throw new Error([
    `Refusing to import generated agent output: ${input.sourcePath}`,
    "Generated files are rendered results, not the source of truth.",
    `Choose a personal/system source, or use an audited ownership override for claim ${inspection.claim!.claimId}.`,
  ].join("\n"));
}
