import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const fixtureRoot = join(dirname(fileURLToPath(import.meta.url)), "fixtures/gentle-ai-managed-update");

type Asset = { target: "claude" | "codex" | "antigravity"; scope: "global" | "workspace"; path: string; sha256: string };
type Marker = Asset & { marker: "<!-- gentle-ai:managed -->" | "<!-- gentlesmith:overlay -->" | "<!-- user:preserved -->"; markerType: "gentle-ai-managed" | "gentlesmith-overlay" | "user-preserved" };
type Manifest = { provenance: { before: { status: "dirty"; version: string; build: string; source: "sanitized-fixture" }; after: { status: "verified"; version: "v3.1.0"; releaseCommit: string; sourceUrls: string[] } }; before: Asset[]; after: Asset[]; markers: { before: Marker[]; after: Marker[] }; state: { before: { path: string; sha256: string }; after: { path: string; sha256: string } }; conclusions: string[]; gaps: string[] };

async function manifest(): Promise<Manifest> {
  return JSON.parse(await readFile(join(fixtureRoot, "manifest.json"), "utf8")) as Manifest;
}

async function digest(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(join(fixtureRoot, path))).digest("hex");
}

describe("gentle-ai managed-update compatibility", () => {
  test("fixture integrity provides sanitized provenance, complete target hashes, markers, state, and no live-write behavior", async () => {
    const fixture = await manifest();
    expect(fixture.provenance.before).toEqual({ status: "dirty", version: "2.4.0+dirty", build: "sanitized-local-build", source: "sanitized-fixture" });
    expect(fixture.provenance.after).toEqual({ status: "verified", version: "v3.1.0", releaseCommit: "cfc415ce4d330ada53ff6ece99f9f11b63956f51", sourceUrls: ["https://github.com/gentleman-programming/gentle-ai/releases/tag/v3.1.0"] });
    expect([...fixture.before, ...fixture.after]).toHaveLength(12);
    expect(new Set([...fixture.before, ...fixture.after].map((asset) => `${asset.target}:${asset.scope}`))).toEqual(new Set(["claude:global", "claude:workspace", "codex:global", "codex:workspace", "antigravity:global", "antigravity:workspace"]));
    await expect(Promise.all([...fixture.before, ...fixture.after].map((asset) => digest(asset.path)))).resolves.toEqual([...fixture.before, ...fixture.after].map((asset) => asset.sha256));
    await expect(Promise.all([...fixture.markers.before, ...fixture.markers.after].map((marker) => digest(marker.path)))).resolves.toEqual([...fixture.markers.before, ...fixture.markers.after].map((marker) => marker.sha256));
    expect(await digest(fixture.state.before.path)).toBe(fixture.state.before.sha256);
    expect(await digest(fixture.state.after.path)).toBe(fixture.state.after.sha256);
  });

  test("compatibility rejects version-only, missing/conflicting provenance, semantic mismatch, unresolved v2.5/v2.6, and rollback gaps with no-go", async () => {
    const { assessGentleAiCompatibility } = await import("../src/domain/gentle-ai-compatibility");
    const complete = { stateSchema: true, carrierMapping: true, markerValidity: true, scopeAndHashes: true, v25v26History: true, rollbackSemantics: true };
    expect(assessGentleAiCompatibility({ provenance: { status: "missing" }, evidence: complete })).toMatchObject({ status: "ambiguous", pilot: "no-go" });
    expect(assessGentleAiCompatibility({ provenance: { status: "conflicting", version: "v3.1.0" }, evidence: complete })).toMatchObject({ status: "incompatible", pilot: "no-go" });
    expect(assessGentleAiCompatibility({ provenance: { status: "verified", version: "v3.1.0" }, evidence: complete })).toMatchObject({ status: "ambiguous", pilot: "no-go" });
    const verified = { status: "verified" as const, version: "v3.1.0", releaseCommit: "cfc415ce4d330ada53ff6ece99f9f11b63956f51" };
    expect(assessGentleAiCompatibility({ provenance: verified, evidence: { ...complete, contractFingerprint: "expected", observedContractFingerprint: "other" } })).toMatchObject({ status: "incompatible", gaps: ["contract-fingerprint"], pilot: "no-go" });
    expect(assessGentleAiCompatibility({ provenance: verified, evidence: { ...complete, contractFingerprint: "expected" } })).toMatchObject({ status: "incompatible", gaps: ["contract-fingerprint"], pilot: "no-go" });
    expect(assessGentleAiCompatibility({ provenance: verified, evidence: { ...complete, observedContractFingerprint: "observed" } })).toMatchObject({ status: "incompatible", gaps: ["contract-fingerprint"], pilot: "no-go" });
    expect(assessGentleAiCompatibility({ provenance: verified, evidence: { ...complete, v25v26History: false, rollbackSemantics: false } })).toMatchObject({ status: "incompatible", gaps: ["rollback-semantics", "v2.5-v2.6-history"], pilot: "no-go" });
  });

  test("ownership exposes exactly four classes, preserves non-overlay regions, and records upstream-only workflow observations", async () => {
    const { classifyManagedUpdateRegions, observeUpstreamCapabilities } = await import("../src/domain/gentle-ai-compatibility");
    const regions = classifyManagedUpdateRegions([
      { id: "managed", owner: "gentle-ai", source: "after/codex/global/AGENTS.md", sha256: "a" },
      { id: "overlay", owner: "gentlesmith-overlay", source: "after/codex/workspace/AGENTS.md", sha256: "b" },
      { id: "user", owner: "user", source: "after/claude/workspace/CLAUDE.md", sha256: "c" },
      { id: "unknown", source: "after/antigravity/workspace/AGENTS.md", sha256: "d" },
    ]);
    expect(new Set(regions.map((region) => region.owner))).toEqual(new Set(["gentle-ai", "gentlesmith-overlay", "user", "ambiguous"]));
    expect(regions.map((region) => [region.id, region.preserved])).toEqual([["managed", true], ["overlay", false], ["user", true], ["unknown", true]]);
    expect(observeUpstreamCapabilities(["odd-default", "explicit-sdd", "user-owned-rdd", "configured-tdd", "work-unit-delivery"])).toEqual([
      { capability: "configured-tdd", owner: "upstream-observation" }, { capability: "explicit-sdd", owner: "upstream-observation" },
      { capability: "odd-default", owner: "upstream-observation" }, { capability: "user-owned-rdd", owner: "upstream-observation" },
      { capability: "work-unit-delivery", owner: "upstream-observation" },
    ]);
  });

  test("capture produces a complete order-invariant envelope and parses every fixture marker", async () => {
    const { captureManagedUpdateEvidence, parseManagedUpdateMarker } = await import("../src/domain/gentle-ai-compatibility");
    const fixture = await manifest();
    const input = { provenance: fixture.provenance, assets: [...fixture.before, ...fixture.after], markers: [...fixture.markers.before, ...fixture.markers.after], state: fixture.state, conclusions: fixture.conclusions, gaps: fixture.gaps };
    const captured = captureManagedUpdateEvidence(input);
    expect(captured).toEqual(captureManagedUpdateEvidence({ ...input, assets: [...input.assets].reverse(), markers: [...input.markers].reverse(), conclusions: [...input.conclusions].reverse(), gaps: [...input.gaps].reverse() }));
    expect(captured).toMatchObject({ provenance: fixture.provenance, state: fixture.state, conclusions: [...fixture.conclusions].sort(), gaps: [...fixture.gaps].sort() });
    expect(captured.assets).toHaveLength(12);
    await expect(Promise.all([...fixture.markers.before, ...fixture.markers.after].map(async (entry) => parseManagedUpdateMarker(await readFile(join(fixtureRoot, entry.path), "utf8"))))).resolves.toEqual([...fixture.markers.before, ...fixture.markers.after].map(({ marker, markerType }) => ({ marker, markerType })));
  });

  test("assessment is deterministic, preserves foreign regions, and blocks an incomplete pilot", async () => {
    const { assessGentleAiManagedUpdate } = await import("../src/application/gentle-ai-managed-update-assessment");
    const sourceSha256 = "a".repeat(64);
    const previewSha256 = "b".repeat(64);
    const report = assessGentleAiManagedUpdate({
      compatibility: { status: "compatible", provenance: { status: "verified", version: "v3.1.0", releaseCommit: "cfc415ce4d330ada53ff6ece99f9f11b63956f51" }, gaps: [], pilot: "go" },
      regions: [
        { id: "managed", owner: "gentle-ai", source: "a", sha256: sourceSha256 },
        { id: "overlay", owner: "gentlesmith-overlay", source: "b", sha256: previewSha256 },
        { id: "user", owner: "user", source: "c", sha256: sourceSha256 },
        { id: "unknown", source: "d", sha256: previewSha256 },
      ],
      upstreamCapabilities: ["configured-tdd", "odd-default"],
      preview: { sourceSha256, previewSha256, collisions: ["managed"], backupSet: ["state.json", "AGENTS.md"], restoreBoundary: "Restore only state.json and AGENTS.md from the hash-matched preview transaction." },
      evidence: { completeSnapshots: false, rollbackSemantics: false, sourceSha256 },
    });
    expect(report).toMatchObject({ pilot: "no-go", gaps: ["ownership-collisions", "rollback-semantics", "snapshot-completeness"], preview: { readOnly: true, backupSet: ["AGENTS.md", "state.json"] } });
    expect(report.regions.map(({ owner, preserved }) => [owner, preserved])).toEqual([["ambiguous", true], ["gentle-ai", true], ["gentlesmith-overlay", false], ["user", true]]);
    expect(report.upstreamObservations).toEqual([{ capability: "configured-tdd", owner: "upstream-observation" }, { capability: "odd-default", owner: "upstream-observation" }]);
    expect(assessGentleAiManagedUpdate({
      compatibility: { status: "compatible", provenance: { status: "verified", version: "v3.1.0", releaseCommit: "c".repeat(40) }, gaps: [], pilot: "go" },
      regions: report.regions.map(({ owner, preserved: _preserved, ...region }) => ({
        ...region, ...(owner === "ambiguous" ? {} : { owner }),
      })), upstreamCapabilities: [],
      preview: { sourceSha256, previewSha256, collisions: [], backupSet: ["AGENTS.md"], restoreBoundary: "Restore AGENTS.md." },
      evidence: { completeSnapshots: true, rollbackSemantics: true, sourceSha256 },
    }).pilot).toBe("go");
    const complete = {
      compatibility: { status: "compatible" as const, provenance: { status: "verified" as const, version: "v3.1.0", releaseCommit: "d".repeat(40) }, gaps: [], pilot: "go" as const },
      regions: [
        { id: "user", owner: "user" as const, source: "c", sha256: sourceSha256 },
        { id: "managed", owner: "gentle-ai" as const, source: "a", sha256: previewSha256 },
        { id: "overlay", owner: "gentlesmith-overlay" as const, source: "b", sha256: sourceSha256 },
        { id: "unknown", source: "d", sha256: previewSha256 },
      ],
      upstreamCapabilities: ["odd-default" as const],
      preview: { sourceSha256, previewSha256, collisions: [], backupSet: ["AGENTS.md"], restoreBoundary: "Restore AGENTS.md." },
      evidence: { completeSnapshots: true, rollbackSemantics: true, sourceSha256 },
    };
    expect(assessGentleAiManagedUpdate(complete)).toEqual(assessGentleAiManagedUpdate({ ...complete, regions: [...complete.regions].reverse() }));
    expect(assessGentleAiManagedUpdate({ ...complete, compatibility: { ...complete.compatibility, status: "ambiguous", pilot: "no-go" } }).pilot).toBe("no-go");
    expect(assessGentleAiManagedUpdate({ ...complete, preview: { ...complete.preview, collisions: ["managed"] } }).pilot).toBe("no-go");
    expect(assessGentleAiManagedUpdate({ ...complete, evidence: { ...complete.evidence, sourceSha256: "bad" } }).pilot).toBe("no-go");
  });

  test("assessment fails closed when any ownership region lacks complete identity evidence", async () => {
    const { assessGentleAiManagedUpdate } = await import("../src/application/gentle-ai-managed-update-assessment");
    const sourceSha256 = "a".repeat(64);
    const complete = {
      compatibility: { status: "compatible" as const, provenance: { status: "verified" as const, version: "v3.1.0", releaseCommit: "d".repeat(40) }, gaps: [], pilot: "go" as const },
      regions: [
        { id: "managed", owner: "gentle-ai" as const, source: "managed.md", sha256: sourceSha256 },
        { id: "overlay", owner: "gentlesmith-overlay" as const, source: "overlay.md", sha256: sourceSha256 },
        { id: "user", owner: "user" as const, source: "user.md", sha256: sourceSha256 },
        { id: "ambiguous", source: "ambiguous.md", sha256: sourceSha256 },
      ],
      upstreamCapabilities: [],
      preview: { sourceSha256, previewSha256: "b".repeat(64), collisions: [], backupSet: ["AGENTS.md"], restoreBoundary: "Restore AGENTS.md." },
      evidence: { completeSnapshots: true, rollbackSemantics: true, sourceSha256 },
    };
    const invalidRecords = complete.regions.flatMap((region, index) => [
      { index, region: { ...region, id: index % 2 === 0 ? "" : "  " } },
      { index, region: { ...region, source: index % 2 === 0 ? "" : "  " } },
      { index, region: { ...region, sha256: index % 2 === 0 ? "" : "not-a-sha256" } },
    ]);

    for (const invalid of invalidRecords) {
      const regions = complete.regions.map((region, index) => index === invalid.index ? invalid.region : region);
      const report = assessGentleAiManagedUpdate({ ...complete, regions });
      expect(report).toMatchObject({ pilot: "no-go" });
      expect(report.gaps).toContain("region-evidence-completeness");
    }
  });
});
