import type {
  OwnershipSourceSnapshot,
} from "../domain/ownership";

export type GentleAiVersionObservation =
  | { status: "absent" }
  | { status: "present-unverified"; version?: string; sources: readonly OwnershipSourceSnapshot[] }
  | { status: "verified"; version: string; sources: readonly OwnershipSourceSnapshot[];
      provenance?: { status: "verified"; version: string; evidence: "homebrew-install-receipt" } };
