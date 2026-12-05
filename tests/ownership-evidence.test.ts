import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { collectGentlesmithOwnershipEvidence } from "../src/adapters/gentlesmith-ownership-evidence";
import {
  loadExternalSetupOwnershipEvidence,
  type ExternalEvidenceLoadOptions,
} from "../src/adapters/external-setup-ownership-evidence";
import type { OwnershipClaim, OwnershipSourceSnapshot } from "../src/domain/ownership";

const fixture = async (name: string): Promise<unknown> => JSON.parse(
  await readFile(join(import.meta.dir, "fixtures/ownership/evidence", name), "utf8"),
);

const source = (path: string, sha256: string, identityKey?: string): OwnershipSourceSnapshot =>
  ({ path, sha256, identityKey });

describe("ownership evidence adapters", () => {
  test("normalizes first-party plans without product-specific policy", () => {
    const claims: OwnershipClaim[] = [
      {
        claimId: "z-region",
        ownerId: "gentlesmith",
        resourceId: "carrier:agents",
        ancestorResourceIds: [],
        mode: "managed-region",
        regionId: "gentlesmith",
      },
      {
        claimId: "a-child",
        ownerId: "gentlesmith",
        resourceId: "file:cursor/a.mdc",
        ancestorResourceIds: ["dir:cursor-rules"],
        mode: "whole-file",
      },
    ];

    const batch = collectGentlesmithOwnershipEvidence({
      providerVersion: "0.4.0-beta.0",
      claims,
      sources: [source("targets/cursor.yaml", "target-hash")],
      observedAt: "2026-07-17T00:00:00.000Z",
    });

    expect(batch.state).toBe("verified");
    expect(batch.claims.map(({ claimId }) => claimId)).toEqual(["a-child", "z-region"]);
    expect(batch.diagnostics).toEqual([]);
    expect(claims.map(({ claimId }) => claimId)).toEqual(["z-region", "a-child"]);
  });

  test("loads verified current external evidence", async () => {
    const raw = await fixture("gentle-ai-verified.json");
    const batch = loadExternalSetupOwnershipEvidence(raw, {
      providerAvailable: true,
      supportedProviderVersions: ["2.1.6"],
      currentSources: [source("state/gentle-ai.json", "ga-hash", "inode:1:10")],
    });

    expect(batch.state).toBe("verified");
    expect(batch.providerId).toBe("gentle-ai");
    expect(batch.claims).toHaveLength(1);
    expect(batch.claims[0]?.ownerId).toBe("gentle-ai");
    expect(batch.diagnostics).toEqual([]);
  });

  test("keeps implicated stale claims and blocks on hash or identity drift", async () => {
    const batch = loadExternalSetupOwnershipEvidence(
      await fixture("gentle-ai-verified.json"),
      {
        providerAvailable: true,
        supportedProviderVersions: ["2.1.6"],
        currentSources: [source("state/gentle-ai.json", "changed", "inode:1:11")],
      },
    );

    expect(batch.state).toBe("stale");
    expect(batch.claims).toHaveLength(1);
    expect(batch.diagnostics.map(({ code, severity }) => [code, severity])).toEqual([
      ["source-drift", "block"],
    ]);
  });

  test("makes a portable snapshot inactive when its manager and local evidence are absent", async () => {
    const batch = loadExternalSetupOwnershipEvidence(
      await fixture("synaptic-portable.json"),
      {
        providerAvailable: false,
        supportedProviderVersions: ["1.4.0"],
        currentSources: [],
        portableSnapshot: true,
      },
    );

    expect(batch.state).toBe("unavailable");
    expect(batch.claims).toEqual([]);
    expect(batch.portableClaims).toHaveLength(1);
    expect(batch.diagnostics.map(({ code, severity }) => [code, severity])).toEqual([
      ["provider-unavailable", "warning"],
    ]);
  });

  test("keeps matching local claims authoritative when the executable is absent", async () => {
    const batch = loadExternalSetupOwnershipEvidence(
      await fixture("synaptic-portable.json"),
      {
        providerAvailable: false,
        supportedProviderVersions: ["1.4.0"],
        currentSources: [source("harness/setup/host.md", "synaptic-hash")],
        portableSnapshot: true,
      },
    );

    expect(batch.state).toBe("verified");
    expect(batch.claims).toHaveLength(1);
    expect(batch.diagnostics[0]?.code).toBe("provider-unavailable");
  });


  for (const [name, claim] of [
    ["null", null], ["number", 42], ["string", "claim"], ["boolean", true],
  ] as const) {
    test(`fails closed without throwing for ${name} claims`, () => {
      let batch: ReturnType<typeof loadExternalSetupOwnershipEvidence> | undefined;
      expect(() => {
        batch = loadExternalSetupOwnershipEvidence({
          schemaVersion: 1, provider: { id: "x", version: "1" },
          observedAt: "2026-07-17T00:00:00.000Z", claims: [claim], sources: [],
        }, { providerAvailable: true, currentSources: [] });
      }).not.toThrow();
      expect(batch?.state).toBe("malformed");
      expect(batch?.claims).toEqual([]);
      expect(batch?.diagnostics).toEqual([
        expect.objectContaining({ code: "malformed-evidence", severity: "block" }),
      ]);
    });
  }

  const invalidCases: Array<readonly [string, unknown,
    Partial<ExternalEvidenceLoadOptions>, string]> = [
    ["malformed", { schemaVersion: 1 }, {}, "malformed-evidence"],
    [
      "unsupported schema",
      { schemaVersion: 2, provider: { id: "x", version: "1" }, claims: [], sources: [] },
      {},
      "unsupported-schema",
    ],
    [
      "unsupported provider version",
      { schemaVersion: 1, provider: { id: "x", version: "2" }, observedAt: "2026-07-17T00:00:00.000Z", claims: [], sources: [] },
      { supportedProviderVersions: ["1"] },
      "unsupported-provider-version",
    ],
  ];

  for (const [name, raw, overrides, code] of invalidCases) {
    test(`fails closed for ${name}`, () => {
      const batch = loadExternalSetupOwnershipEvidence(raw, {
        providerAvailable: true,
        currentSources: [],
        ...overrides,
      });
      expect(batch.claims).toEqual([]);
      expect(batch.diagnostics).toEqual([
        expect.objectContaining({ code, severity: "block" }),
      ]);
    });
  }
});
