import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { inspectManagedRegions, spliceGentlesmithBytes } from "../src/domain/managed-regions";
import { proveWriteFootprint } from "../src/domain/write-footprint";
import type { OwnershipEvidenceBatch } from "../src/domain/ownership";

const block = Buffer.from("<!-- gentle-ai-overlay:gentlesmith -->\nJarvis\n<!-- /gentle-ai-overlay:gentlesmith -->");
const source = Buffer.from("Human 🧭\r\n<!-- gentle-ai:persona -->\nother\n<!-- /gentle-ai:persona -->\r\n");
const identity = {
  canonicalPath: "/tmp/agent/AGENTS.md", exists: true, blocked: false,
  inodeKey: "inode:1:7", resourceKeys: ["inode:1:7", "path:/tmp/agent/AGENTS.md"],
};
const batch = (state: OwnershipEvidenceBatch["state"], claims: OwnershipEvidenceBatch["claims"] = []): OwnershipEvidenceBatch => ({
  providerId: "external", observedAt: "2026-09-29T00:00:00Z", state, claims,
  portableClaims: [], sources: [], diagnostics: [],
});
const splice = (before = source, ownedBlock = block) => Buffer.from(spliceGentlesmithBytes(
  before, inspectManagedRegions(before.toString("utf8")), ownedBlock, "prepend",
).bytes);
const own = (before = source, after = splice(before), evidence = [batch("unavailable")]) => ({
  phase: "preview" as const, identity, source: before, final: after, evidence,
  intent: { kind: "own-managed-splice" as const, placement: "prepend" as const, block },
});

describe("typed write footprint", () => {
  test("proves an exact own-region splice while unavailable evidence remains a warning, not authority", () => {
    const preview = proveWriteFootprint(own());
    expect(preview.status).toBe("allow");
    if (preview.status !== "allow") return;
    expect(preview.warnings).toContain("evidence-unavailable:external");
    expect(preview.proof.kind).toBe("own-managed-splice");
    expect(preview.proof.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.proof.canonicalPath).toBe(identity.canonicalPath);
    expect(proveWriteFootprint({ ...own(), phase: "apply", reviewedProofSha256: preview.proof.sha256 }).status).toBe("allow");
  });

  test("rejects even one changed foreign byte and malformed or nested markers", () => {
    const changedForeign = splice();
    changedForeign[0] = "h".charCodeAt(0);
    expect(proveWriteFootprint(own(source, changedForeign)).status).toBe("block");
    const malformed = Buffer.from("<!-- gentle-ai:persona -->\nforeign");
    expect(proveWriteFootprint(own(malformed, malformed)).status).toBe("block");
    const nested = Buffer.from("<!-- gentle-ai-overlay:gentlesmith -->\n<!-- gentle-ai:persona -->\nforeign\n<!-- /gentle-ai:persona -->\n<!-- /gentle-ai-overlay:gentlesmith -->");
    expect(proveWriteFootprint(own(nested, nested)).status).toBe("block");
  });

  test("rejects observed intersecting claims, including a path alias of the inode", () => {
    const claim = { claimId: "external-whole", ownerId: "external", resourceId: "path:/tmp/agent/AGENTS.md",
      ancestorResourceIds: [], mode: "whole-file" as const };
    expect(proveWriteFootprint(own(source, splice(), [batch("verified", [claim])])).status).toBe("block");
  });

  test("blocks when a verified evidence batch carries a blocking diagnostic", () => {
    const blocking = { ...batch("verified"), diagnostics: [{ code: "unsafe-source", severity: "block" as const, providerId: "external" }] };
    expect(proveWriteFootprint(own(source, splice(), [blocking]))).toEqual({ status: "block", reason: "ownership-evidence-invalid" });
  });

  test("does not trust an external provider's self-owner label or an unresolved subtree footprint", () => {
    const spoofed = { claimId: "spoofed", ownerId: "gentlesmith",
      resourceId: identity.inodeKey, ancestorResourceIds: [], mode: "whole-file" as const };
    const subtree = { claimId: "subtree", ownerId: "external", resourceId: "path:/tmp/agent",
      ancestorResourceIds: [], mode: "directory-subtree" as const,
      exactChildResourceIds: [identity.inodeKey], existingChildResourceIds: [identity.inodeKey] };
    expect(proveWriteFootprint(own(source, splice(), [batch("verified", [spoofed])])).status).toBe("block");
    expect(proveWriteFootprint(own(source, splice(), [batch("verified", [subtree])])).status).toBe("block");
  });

  test("blocks an external provider's exact own-region claim even when owner and provider IDs are spoofed", () => {
    const spoofed = { claimId: "spoofed-own-region", ownerId: "gentlesmith",
      resourceId: identity.inodeKey, ancestorResourceIds: [], mode: "managed-region" as const,
      regionId: "gentlesmith:document" };
    const external = { ...batch("verified", [spoofed]), providerId: "gentlesmith" };
    expect(proveWriteFootprint(own(source, splice(), [external])).status).toBe("block");
  });

  test("does not authorize unknown whole-file writes or external deletion from empty claims, even verified ones", () => {
    for (const state of ["unavailable", "verified"] as const) {
      const common = { phase: "preview" as const, identity, source, final: Buffer.from("replacement"), evidence: [batch(state)] };
      expect(proveWriteFootprint({ ...common, intent: { kind: "whole-file-replace" } }).status).toBe("block");
      expect(proveWriteFootprint({ ...common, intent: { kind: "external-manager-persona-retire", managerId: "gentle-ai", markerId: "gentle-ai:persona" } }).status).toBe("block");
    }
  });

  test("binds reviewed proof to source bytes, canonical path, and inode at apply", () => {
    const preview = proveWriteFootprint(own());
    if (preview.status !== "allow") throw new Error("expected preview proof");
    const changedSource = Buffer.from("changed source\n");
    expect(proveWriteFootprint({ ...own(changedSource, splice(changedSource)), phase: "apply",
      reviewedProofSha256: preview.proof.sha256 }).status).toBe("block");
    for (const changedIdentity of [
      { ...identity, canonicalPath: "/tmp/other/AGENTS.md" },
      { ...identity, inodeKey: "inode:1:8", resourceKeys: ["inode:1:8", "path:/tmp/agent/AGENTS.md"] },
    ]) expect(proveWriteFootprint({ ...own(), identity: changedIdentity, phase: "apply",
      reviewedProofSha256: preview.proof.sha256 }).status).toBe("block");
    expect(proveWriteFootprint({ ...own(), identity: { ...identity, canonicalPath: "" } }).status).toBe("block");
  });

  test("does not grant private-target authority from a caller-declared lexical root", () => {
    const before = Buffer.from("agent: codex\nprofile: old\ndestination: /tmp/agent/AGENTS.md\n");
    const after = Buffer.from("agent: codex\nprofile: next\ndestination: /tmp/agent/AGENTS.md\n");
    const targetIdentity = { ...identity, canonicalPath: "/tmp/runtime/targets/codex.yaml" };
    const input = { phase: "preview" as const, identity: targetIdentity, source: before, final: after,
      evidence: [batch("unavailable")], intent: { kind: "private-target-binding" as const,
        declaredTargetsRoot: "/tmp/runtime/targets", targetName: "codex", oldProfile: "old", newProfile: "next" } };
    expect(proveWriteFootprint(input)).toEqual({ status: "block", reason: "private-target-root-attestation-required" });
    expect(proveWriteFootprint({ ...input, final: Buffer.from("agent: rogue\nprofile: next\ndestination: /tmp/agent/AGENTS.md\n") })).toEqual(
      { status: "block", reason: "private-target-binding-not-exact" });
    expect(proveWriteFootprint({ ...input, intent: { ...input.intent, declaredTargetsRoot: "/tmp/other" } })).toEqual(
      { status: "block", reason: "private-target-binding-unverified" });
  });

  test("manual exact-span deletion needs distinct selected-byte confirmation and reviewed proof", () => {
    const before = Buffer.from("Human\n<!-- gentle-ai:persona -->\nold\n<!-- /gentle-ai:persona -->\nKeep\n");
    const start = before.indexOf("<!-- gentle-ai:persona -->");
    const end = before.indexOf("<!-- /gentle-ai:persona -->") + "<!-- /gentle-ai:persona -->".length;
    const after = Buffer.concat([before.subarray(0, start), before.subarray(end)]);
    const input = { phase: "preview" as const, identity, source: before, final: after,
      evidence: [batch("unavailable")], intent: { kind: "manual-span-delete" as const,
        selection: { kind: "managed-region" as const, markerId: "gentle-ai:persona", start, end } } };
    const preview = proveWriteFootprint(input);
    expect(preview.status).toBe("allow");
    if (preview.status !== "allow") return;
    expect(preview.proof.selectedSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(proveWriteFootprint({ ...input, phase: "apply", reviewedProofSha256: preview.proof.sha256 }).status).toBe("block");
    expect(proveWriteFootprint({ ...input, phase: "apply", reviewedProofSha256: preview.proof.sha256,
      selectedByteConfirmationSha256: preview.proof.selectedSha256 }).status).toBe("allow");
    expect(proveWriteFootprint({ ...input, phase: "apply", reviewedProofSha256: preview.proof.sha256,
      selectedByteConfirmationSha256: "0".repeat(64) }).status).toBe("block");
  });

  test("allows an exact unmarked selection only after the same distinct confirmation", () => {
    const before = Buffer.from("Intro\n## Old rule\nremove\n## Keep\nstay\n");
    const start = before.indexOf("## Old rule");
    const end = before.indexOf("## Keep");
    const final = Buffer.concat([before.subarray(0, start), before.subarray(end)]);
    const input = { phase: "preview" as const, identity, source: before, final,
      evidence: [batch("unavailable")], intent: { kind: "manual-span-delete" as const,
        selection: { kind: "unmarked" as const, start, end } } };
    const preview = proveWriteFootprint(input);
    expect(preview.status).toBe("allow");
    if (preview.status !== "allow") return;
    expect(proveWriteFootprint({ ...input, phase: "apply", reviewedProofSha256: preview.proof.sha256,
      selectedByteConfirmationSha256: preview.proof.selectedSha256 }).status).toBe("allow");
  });

  test("manual deletion rejects partial, nested, and unselected foreign bytes", () => {
    const before = Buffer.from("<!-- gentle-ai:persona -->\n<!-- gentle-ai:rules -->\nnested\n<!-- /gentle-ai:rules -->\n<!-- /gentle-ai:persona -->\n");
    const end = before.indexOf("<!-- /gentle-ai:persona -->") + "<!-- /gentle-ai:persona -->".length;
    const final = before.subarray(end);
    const common = { phase: "preview" as const, identity, source: before, final, evidence: [batch("verified")] };
    expect(proveWriteFootprint({ ...common, intent: { kind: "manual-span-delete", selection: {
      kind: "managed-region", markerId: "gentle-ai:persona", start: 0, end,
    } } }).status).toBe("block");
    const simple = Buffer.from("Human\n<!-- gentle-ai:persona -->\nold\n<!-- /gentle-ai:persona -->\nKeep\n");
    const start = simple.indexOf("<!-- gentle-ai:persona -->");
    expect(proveWriteFootprint({ ...common, source: simple, final: simple.subarray(start + 1),
      intent: { kind: "manual-span-delete", selection: { kind: "unmarked", start: 0, end: start + 1 } } }).status).toBe("block");
  });
});

test("opaque body bytes do not permit malformed UTF-8 inside a recognized marker", () => {
  const invalidMarker = Buffer.concat([
    Buffer.from("<!-- gentle-ai:per"), Buffer.from([0xff]), Buffer.from("sona -->\nBody\n<!-- /gentle-ai:per"),
    Buffer.from([0xff]), Buffer.from("sona -->\n"),
  ]);
  const final = Buffer.concat([block, Buffer.from("\n\n"), invalidMarker]);
  expect(proveWriteFootprint(own(invalidMarker, final)).status).toBe("block");
});
