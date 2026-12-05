import { describe, expect, test } from "bun:test";
import {
  prepareOwnershipPreflight,
  revalidateOwnershipPreflight,
  type FilesystemIdentityPort,
  type OwnershipEvidenceProvider,
  type PreflightIdentitySnapshot,
} from "../src/application/ownership-preflight";
import type {
  OwnershipClaim,
  OwnershipEvidenceBatch,
} from "../src/domain/ownership";

const whole = (claimId: string, ownerId: string): OwnershipClaim => ({
  claimId, ownerId, resourceId: "unresolved", ancestorResourceIds: [], mode: "whole-file",
});
const region = (claimId: string, ownerId: string, regionId: string): OwnershipClaim => ({
  claimId, ownerId, resourceId: "unresolved", ancestorResourceIds: [],
  mode: "managed-region", regionId,
});
const identity = (
  absolutePath: string,
  resourceKey: string,
  blocked = false,
): PreflightIdentitySnapshot => ({
  absolutePath,
  resourceKeys: [resourceKey],
  blocked,
  diagnostics: blocked
    ? [{ code: "unsafe-path", severity: "block", path: absolutePath }]
    : [],
});
const batch = (
  providerId: string,
  claims: readonly OwnershipClaim[] = [],
  state: OwnershipEvidenceBatch["state"] = "verified",
  diagnostic?: { code: string; severity: "warning" | "block" },
): OwnershipEvidenceBatch => ({
  providerId,
  providerVersion: "1",
  observedAt: "2026-07-17T00:00:00.000Z",
  state,
  claims,
  portableClaims: claims,
  sources: [{ path: `${providerId}.json`, sha256: `${providerId}-hash` }],
  diagnostics: diagnostic ? [{ ...diagnostic, providerId }] : [],
});

function filesystem(
  snapshots: Record<string, PreflightIdentitySnapshot>,
  drift = new Set<string>(),
): FilesystemIdentityPort<string, PreflightIdentitySnapshot> {
  return {
    inspect: async (input) => snapshots[input]!,
    revalidate: async (snapshot) => ({
      valid: !drift.has(snapshot.absolutePath),
      changedFields: drift.has(snapshot.absolutePath) ? ["resourceKeys"] : [],
      current: snapshot,
    }),
  };
}

function provider(initial: OwnershipEvidenceBatch): OwnershipEvidenceProvider & {
  setCurrent(next: OwnershipEvidenceBatch): void;
} {
  let current = initial;
  return {
    providerId: initial.providerId,
    collect: async () => current,
    revalidate: async () => current,
    setCurrent: (next) => { current = next; },
  };
}

describe("ownership preflight", () => {
  test("prepares a complete safe plan with disjoint managed regions", async () => {
    const foreign = region("foreign", "owner:b", "foreign-region");
    foreign.resourceId = "alias:carrier";
    const result = await prepareOwnershipPreflight({
      operationId: "sync-safe",
      claims: [{ claim: region("planned", "owner:a", "planned-region"), identityInput: "target" }],
    }, {
      filesystem: filesystem({ target: identity("/tmp/target", "alias:carrier") }),
      evidenceProviders: [provider(batch("external", [foreign]))],
    });

    expect(result.outcome).toBe("allow");
    expect(result.prepared?.claims.map(({ resourceId }) => resourceId)).toEqual([
      "alias:carrier", "alias:carrier",
    ]);
  });

  test("blocks a mixed plan when a foreign whole-file claim intersects", async () => {
    const foreign = whole("foreign", "owner:b");
    foreign.resourceId = "alias:carrier";
    const result = await prepareOwnershipPreflight({
      operationId: "sync-blocked",
      claims: [{ claim: region("planned", "owner:a", "persona"), identityInput: "target" }],
    }, {
      filesystem: filesystem({ target: identity("/tmp/target", "alias:carrier") }),
      evidenceProviders: [provider(batch("external", [foreign]))],
    });

    expect(result.outcome).toBe("block");
    expect(result.prepared).toBeUndefined();
    expect(result.diagnostics.map(({ code }) => code)).toContain("whole-file-intersection");
  });

  test("blocks a foreign whole-file claim on any alias of the inspected file", async () => {
    const foreign = whole("foreign", "owner:b");
    foreign.resourceId = "path:/tmp/target";
    const result = await prepareOwnershipPreflight({
      operationId: "sync-alias",
      claims: [{ claim: region("planned", "owner:a", "persona"), identityInput: "target" }],
    }, {
      filesystem: filesystem({ target: {
        absolutePath: "/tmp/target", resourceKeys: ["inode:1:7", "path:/tmp/target"], blocked: false, diagnostics: [],
      } }),
      evidenceProviders: [provider(batch("external", [foreign]))],
    });

    expect(result.outcome).toBe("block");
    expect(result.diagnostics.map(({ code }) => code)).toContain("whole-file-intersection");
  });

  test("fails closed for unsafe identities and implicated stale evidence", async () => {
    const result = await prepareOwnershipPreflight({
      operationId: "unsafe",
      claims: [{ claim: whole("planned", "owner:a"), identityInput: "target" }],
    }, {
      filesystem: filesystem({ target: identity("/tmp/link", "path:/tmp/link", true) }),
      evidenceProviders: [provider(batch(
        "external", [], "stale", { code: "source-drift", severity: "block" },
      ))],
    });

    expect(result.outcome).toBe("block");
    expect(result.diagnostics.map(({ code }) => code)).toEqual([
      "evidence-stale", "source-drift", "unsafe-path",
    ]);
  });

  test("blocks a snapshot whose port sets blocked without emitting diagnostics", async () => {
    const silentlyBlocked = {
      ...identity("/tmp/silent-link", "path:/tmp/silent-link"),
      blocked: true,
      diagnostics: [],
    };
    const result = await prepareOwnershipPreflight({
      operationId: "silent-identity-block",
      claims: [{ claim: whole("planned", "owner:a"), identityInput: "target" }],
    }, {
      filesystem: filesystem({ target: silentlyBlocked }),
      evidenceProviders: [],
    });

    expect(result.outcome).toBe("block");
    expect(result.diagnostics).toContainEqual({
      code: "identity-blocked", severity: "block", source: "identity", subject: "/tmp/silent-link",
    });
  });

  test("enforces every nonverified evidence state even beside warning diagnostics", async () => {
    for (const [state, outcome, severity] of [
      ["unavailable", "warn", "warning"],
      ["stale", "block", "block"],
      ["malformed", "block", "block"],
      ["unsupported", "block", "block"],
    ] as const) {
      const result = await prepareOwnershipPreflight({
        operationId: `state-${state}`,
        claims: [{ claim: whole("planned", "owner:a"), identityInput: "target" }],
      }, {
        filesystem: filesystem({ target: identity("/tmp/new", "path:/tmp/new") }),
        evidenceProviders: [provider(batch(
          "external", [], state, { code: "inventory-warning", severity: "warning" },
        ))],
      });

      expect(result.outcome).toBe(outcome);
      expect(result.diagnostics).toContainEqual({
        code: `evidence-${state}`, severity, source: "evidence", subject: "external",
      });
    }
  });

  test("keeps unavailable non-implicating providers as warnings", async () => {
    const unavailable = provider(batch(
      "external", [], "unavailable", { code: "provider-unavailable", severity: "warning" },
    ));
    const ports = {
      filesystem: filesystem({ target: identity("/tmp/new", "path:/tmp/new") }),
      evidenceProviders: [unavailable],
    };
    const result = await prepareOwnershipPreflight({
      operationId: "portable",
      claims: [{ claim: whole("planned", "owner:a"), identityInput: "target" }],
    }, ports);

    expect(result.outcome).toBe("warn");
    expect(result.prepared).toBeDefined();
    expect((await revalidateOwnershipPreflight(result.prepared!, ports)).valid).toBe(true);
    const missing = await revalidateOwnershipPreflight(result.prepared!, {
      ...ports, evidenceProviders: [],
    });
    expect(missing.diagnostics.map(({ code }) => code)).toEqual([
      "evidence-provider-missing", "evidence-provider-set-drift",
    ]);
  });

  test("invalidates the token when identity drifts before the first write", async () => {
    const evidence = provider(batch("external"));
    const driftingFilesystem = filesystem(
      { target: identity("/tmp/target", "path:/tmp/target") },
      new Set(["/tmp/target"]),
    );
    const plan = {
      operationId: "drift",
      claims: [{ claim: whole("planned", "owner:a"), identityInput: "target" }],
    };
    const prepared = await prepareOwnershipPreflight(plan, {
      filesystem: driftingFilesystem, evidenceProviders: [evidence],
    });
    expect((await revalidateOwnershipPreflight(prepared.prepared!, {
      filesystem: driftingFilesystem, evidenceProviders: [evidence],
    })).diagnostics.map(({ code }) => code)).toEqual(["identity-drift"]);
  });

  test("canonicalizes evidence ordering and time while detecting decision drift", async () => {
    const firstClaim = whole("external-a", "external");
    firstClaim.resourceId = "path:/external/a";
    const secondClaim = region("external-b", "external", "persona");
    secondClaim.resourceId = "path:/external/b";
    const firstSource = { path: "a.json", sha256: "hash-a", identityKey: "inode:1:1" };
    const secondSource = { path: "b.json", sha256: "hash-b", identityKey: "inode:1:2" };
    const firstDiagnostic = {
      providerId: "external", code: "warning-a", severity: "warning" as const, sourcePath: "a.json",
    };
    const secondDiagnostic = {
      providerId: "external", code: "warning-b", severity: "warning" as const, sourcePath: "b.json",
    };
    const initial: OwnershipEvidenceBatch = {
      ...batch("external", [firstClaim, secondClaim]),
      portableClaims: [secondClaim, firstClaim],
      sources: [firstSource, secondSource],
      diagnostics: [firstDiagnostic, secondDiagnostic],
    };
    const evidence = provider(initial);
    const stableFilesystem = filesystem({ target: identity("/tmp/target", "path:/tmp/target") });
    const ports = { filesystem: stableFilesystem, evidenceProviders: [evidence] };
    const before = await prepareOwnershipPreflight({
      operationId: "canonical-evidence",
      claims: [{ claim: whole("planned", "owner:a"), identityInput: "target" }],
    }, ports);
    const reordered = {
      ...initial,
      observedAt: "2026-07-18T00:00:00.000Z",
      claims: [secondClaim, firstClaim],
      portableClaims: [firstClaim, secondClaim],
      sources: [secondSource, firstSource],
      diagnostics: [secondDiagnostic, firstDiagnostic],
    };
    evidence.setCurrent(reordered);

    expect((await revalidateOwnershipPreflight(before.prepared!, ports)).valid).toBe(true);

    const semanticChanges: OwnershipEvidenceBatch[] = [
      { ...reordered, providerId: "changed" },
      { ...reordered, providerVersion: "2" },
      { ...reordered, state: "stale" },
      { ...reordered, claims: [{ ...firstClaim, ownerId: "changed" }, secondClaim] },
      { ...reordered, portableClaims: [{ ...firstClaim, ownerId: "changed" }, secondClaim] },
      { ...reordered, sources: [{ ...firstSource, sha256: "changed" }, secondSource] },
      { ...reordered, sources: [{ ...firstSource, identityKey: "inode:9:9" }, secondSource] },
      { ...reordered, diagnostics: [{ ...firstDiagnostic, code: "changed" }, secondDiagnostic] },
    ];
    for (const changed of semanticChanges) {
      evidence.setCurrent(changed);
      expect((await revalidateOwnershipPreflight(before.prepared!, ports)).diagnostics.map(({ code }) => code))
        .toEqual(["evidence-drift"]);
    }
  });

  test("detects evidence drift when revalidation mutates the previous batch in place", async () => {
    const stableProvider = provider(batch("stable"));
    const initial = batch("mutating");
    const mutatingProvider: OwnershipEvidenceProvider = {
      providerId: initial.providerId,
      collect: async () => initial,
      revalidate: async (previous) => {
        previous.providerVersion = "2";
        return previous;
      },
    };
    const stableFilesystem = filesystem({
      target: identity("/tmp/target", "path:/tmp/target"),
    });
    const ports = {
      filesystem: stableFilesystem,
      evidenceProviders: [stableProvider, mutatingProvider],
    };
    const before = await prepareOwnershipPreflight({
      operationId: "in-place-evidence-drift",
      claims: [{ claim: whole("planned", "owner:a"), identityInput: "target" }],
    }, ports);

    expect((await revalidateOwnershipPreflight(before.prepared!, ports)).diagnostics)
      .toEqual([{
        code: "evidence-drift",
        severity: "block",
        source: "evidence",
        subject: "mutating",
      }]);
  });
});
