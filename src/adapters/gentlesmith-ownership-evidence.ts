import type {
  OwnershipClaim,
  OwnershipEvidenceBatch,
  OwnershipSourceSnapshot,
} from "../domain/ownership";

export interface GentlesmithOwnershipEvidenceInput {
  providerVersion: string;
  observedAt: string;
  claims: readonly OwnershipClaim[];
  sources: readonly OwnershipSourceSnapshot[];
}

export function collectGentlesmithOwnershipEvidence(
  input: GentlesmithOwnershipEvidenceInput,
): OwnershipEvidenceBatch {
  const duplicate = findDuplicate(input.claims.map(({ claimId }) => claimId));
  if (duplicate) {
    return {
      providerId: "gentlesmith",
      providerVersion: input.providerVersion,
      observedAt: input.observedAt,
      state: "malformed",
      claims: [],
      portableClaims: [],
      sources: sortedSources(input.sources),
      diagnostics: [{
        code: "duplicate-claim-id",
        severity: "block",
        providerId: "gentlesmith",
        sourcePath: duplicate,
      }],
    };
  }
  const claims = input.claims
    .map((claim) => ({ ...claim, ownerId: "gentlesmith" }))
    .sort((a, b) => a.claimId.localeCompare(b.claimId));
  return {
    providerId: "gentlesmith",
    providerVersion: input.providerVersion,
    observedAt: input.observedAt,
    state: "verified",
    claims,
    portableClaims: claims,
    sources: sortedSources(input.sources),
    diagnostics: [],
  };
}

function sortedSources(sources: readonly OwnershipSourceSnapshot[]): OwnershipSourceSnapshot[] {
  return [...sources].sort((a, b) => a.path.localeCompare(b.path));
}

function findDuplicate(values: readonly string[]): string | undefined {
  const seen = new Set<string>();
  return values.find((value) => seen.has(value) || !seen.add(value));
}
