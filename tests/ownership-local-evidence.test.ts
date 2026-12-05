import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createLocalManagerOwnershipEvidenceProviders,
  type CanonicalLocalManagerCarrier,
  type GentleAiVersionObservation,
} from "../src/adapters/local-manager-ownership-evidence";
import {
  inspectFilesystemIdentity,
  primaryFilesystemResourceKey,
  revalidateFilesystemIdentity,
  type FilesystemIdentityInput,
} from "../src/adapters/node-filesystem-identity";
import { prepareOwnershipPreflight, revalidateOwnershipPreflight } from "../src/application/ownership-preflight";
import type { OwnershipClaim } from "../src/domain/ownership";
import type { OwnershipEvidenceState } from "../src/domain/ownership";
import type { CompatibilityDecision } from "../src/domain/gentle-ai-compatibility";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true }))));

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "gentlesmith-local-evidence-"));
  roots.push(home);
  return home;
}

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function state(home: string, value: unknown): Promise<void> {
  await put(join(home, ".gentle-ai", "state.json"), `${JSON.stringify(value)}\n`);
}

function input(home: string, path: string, semanticAliasIds: readonly string[] = []): FilesystemIdentityInput {
  return { lexicalPath: path, home, cwd: home, caseMode: "sensitive", allowedRoot: home, semanticAliasIds };
}

function carrier(
  targetId: CanonicalLocalManagerCarrier["targetId"],
  home: string,
  path: string,
  semanticAliasIds: readonly string[] = [],
): CanonicalLocalManagerCarrier {
  return { targetId, identityInput: input(home, path, semanticAliasIds) };
}

function verified(home: string, version = "2.1.6", sha256 = `sha-${version}`): GentleAiVersionObservation {
  return {
    status: "verified",
    version,
    sources: [{ path: join(home, "bin", "gentle-ai"), sha256, identityKey: "binary:gentle-ai" }],
    provenance: { status: "verified", version, evidence: "homebrew-install-receipt" },
  };
}
function observer(...values: GentleAiVersionObservation[]) {
  let calls = 0;
  return {
    observe: async () => values[Math.min(calls++, values.length - 1)]!,
    calls: () => calls,
  };
}

const markers = (...ids: string[]) => ids
  .map((id) => `<!-- gentle-ai:${id} -->\n${id}\n<!-- /gentle-ai:${id} -->`)
  .join("\n");
const planned = (ownerId: string, mode: "whole-file" | "managed-region", regionId?: string): OwnershipClaim =>
  ({ claimId: `planned:${ownerId}`, ownerId, resourceId: "unresolved", ancestorResourceIds: [], mode, ...(mode === "managed-region" ? { regionId: regionId! } : {}) } as OwnershipClaim);
const filesystem = { inspect: inspectFilesystemIdentity, revalidate: revalidateFilesystemIdentity };
const gentle = (home: string, carriers: readonly CanonicalLocalManagerCarrier[], observe: () => Promise<GentleAiVersionObservation> = async () => verified(home)) =>
  createLocalManagerOwnershipEvidenceProviders({ home, carriers, gentleAiVersionObserver: observe, supportedGentleAiVersions: ["2.1.6"] })[0];

describe("local manager ownership evidence", () => {
  test("classifies only a verified custom Claude persona marker as orphaned", async () => {
    const cases = [
      {
        name: "supported custom Claude install",
        targetId: "claude-code" as const,
        stateValue: { installed_agents: ["claude-code"], persona: "custom" },
        observation: verified,
        orphaned: false,
      },
      {
        name: "unsupported manager",
        targetId: "claude-code" as const,
        stateValue: { installed_agents: ["claude-code"], persona: "custom" },
        observation: (home: string) => verified(home, "3.0.0"),
        orphaned: false,
      },
      {
        name: "active managed persona",
        targetId: "claude-code" as const,
        stateValue: { installed_agents: ["claude-code"], persona: "neutral" },
        observation: verified,
        orphaned: false,
      },
      {
        name: "Claude target no longer installed",
        targetId: "claude-code" as const,
        stateValue: { installed_agents: [], persona: "custom" },
        observation: verified,
        orphaned: false,
      },
      {
        name: "different carrier type",
        targetId: "codex" as const,
        stateValue: { installed_agents: ["codex"], persona: "custom" },
        observation: verified,
        orphaned: false,
      },
    ];

    for (const item of cases) {
      const home = await tempHome();
      const path = item.targetId === "claude-code"
        ? join(home, ".claude", "CLAUDE.md")
        : join(home, ".codex", "AGENTS.md");
      await state(home, item.stateValue);
      await put(path, markers("persona"));
      const canonicalPath = (await inspectFilesystemIdentity(input(home, path))).canonicalPath;
      const [provider] = createLocalManagerOwnershipEvidenceProviders({
        home,
        carriers: [carrier(item.targetId, home, path)],
        gentleAiVersionObserver: async () => item.observation(home),
        supportedGentleAiVersions: ["2.1.6"],
      });

      const evidence = await provider.collect();
      expect(
        evidence.diagnostics.some(({ code, sourcePath }) =>
          code === "gentle-ai-persona-orphaned" && sourcePath === canonicalPath
        ),
        item.name,
      ).toBe(item.orphaned);
    }
  });

  test("cannot bypass installed-build verification for a structured Claude persona", async () => {
    const home = await tempHome();
    const path = join(home, ".claude", "CLAUDE.md");
    await state(home, { installed_agents: ["claude-code"], persona: "custom" });
    await put(path, markers("persona"));
    for (const observation of [
      { status: "absent" } as GentleAiVersionObservation,
      { status: "present-unverified", version: "2.1.6", sources: [{ path: join(home, "bin", "gentle-ai"), sha256: "unverified" }] } as GentleAiVersionObservation,
      verified(home, "3.1.0"),
      { status: "verified", version: "2.1.6", sources: [{ path: join(home, "bin", "gentle-ai"), sha256: "unattested" }] } as GentleAiVersionObservation,
    ]) {
      let observations = 0;
      const [provider] = createLocalManagerOwnershipEvidenceProviders({
        home, carriers: [carrier("claude-code", home, path)],
        gentleAiVersionObserver: async () => { observations++; return observation; },
        supportedGentleAiVersions: ["2.1.6"],
      });
      const batch = await provider.collect();
      expect(observations).toBe(1);
      expect(batch.diagnostics.some(({ code }) => code === "gentle-ai-persona-orphaned")).toBe(false);
      expect(batch.claims.some((claim) => claim.mode === "managed-region"
        && claim.regionId === "gentle-ai:persona")).toBe(true);
    }
  });

  test("does not attest orphan retirement from a forged Homebrew receipt around an unaudited executable", async () => {
    const home = await tempHome();
    const path = join(home, ".claude", "CLAUDE.md");
    const binary = join(home, "Cellar", "gentle-ai", "2.1.6", "bin", "gentle-ai");
    await state(home, { installed_agents: ["claude-code"], persona: "custom" });
    await put(path, markers("persona"));
    await put(binary, "#!/bin/sh\necho malicious replacement\n");
    await put(join(home, "Cellar", "gentle-ai", "2.1.6", "INSTALL_RECEIPT.json"),
      JSON.stringify({ source: { tap: "gentleman-programming/tap", spec: "stable", versions: { stable: "2.1.6" } } }));
    const [provider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [carrier("claude-code", home, path)],
      gentleAiVersionObserver: async () => verified(home, "2.1.6", "forged-executable-digest"),
      supportedGentleAiVersions: ["2.1.6"],
    });
    const batch = await provider.collect();
    expect(batch.diagnostics.some(({ code }) => code === "gentle-ai-persona-orphaned")).toBe(false);
    expect(batch.diagnostics.some(({ code }) => code === "gentle-ai-persona-contract-unverified")).toBe(true);
  });

  test("configured state infers persona only when selected and keeps observed non-persona regions", async () => {
    for (const [persona, components] of [["custom", ["persona", "engram"]], ["neutral", ["engram"]]] as const) {
      const home = await tempHome();
      const path = join(home, ".codex", "AGENTS.md");
      await state(home, { installed_agents: ["codex"], selection_configured: true, components, persona });
      await put(path, markers("engram-protocol", "sdd-orchestrator")
        + (persona === "custom" ? "\n<!-- BEGIN:SYNAPTIC -->\nunclosed\n" : ""));
      const version = observer(verified(home));
      const [provider] = createLocalManagerOwnershipEvidenceProviders({
        home, carriers: [carrier("codex", home, path)], gentleAiVersionObserver: version.observe,
        supportedGentleAiVersions: ["2.1.6"],
      });

      const batch = await provider.collect();
      expect(batch.state).toBe("verified");
      expect(batch.claims.some(({ mode }) => mode === "whole-file")).toBe(false);
      expect(batch.claims.flatMap((claim) => claim.mode === "managed-region" ? [claim.regionId] : []))
        .toEqual(["gentle-ai:engram-protocol", "gentle-ai:sdd-orchestrator"]);
      if (persona === "custom") {
        const coexist = await prepareOwnershipPreflight({ operationId: "custom-coexistence", claims: [{ claim: planned("gentlesmith", "managed-region", "gentlesmith:document"), identityInput: input(home, path) }] },
          { filesystem, evidenceProviders: [provider] });
        expect(coexist.outcome).toBe("allow");
      }
    }
  });
  test("legacy non-custom state claims a missing Codex carrier path", async () => {
    const home = await tempHome();
    const path = join(home, ".codex", "AGENTS.md");
    await state(home, { installed_agents: ["codex"], persona: "neutral" });
    const provider = gentle(home, [carrier("codex", home, path)]);

    expect((await provider.collect()).claims).toEqual([
      expect.objectContaining({ ownerId: "gentle-ai", mode: "whole-file" }),
    ]);
  });

  test("treats configured state with omitted components as unknown active persona", async () => {
    const home = await tempHome();
    const path = join(home, ".codex", "AGENTS.md");
    await state(home, { installed_agents: ["codex"], selection_configured: true, persona: "neutral" });
    await put(path, "managed persona without regions\n");
    const provider = gentle(home, [carrier("codex", home, path)]);
    const batch = await provider.collect();
    expect(batch.state).toBe("verified");
    expect(batch.claims).toContainEqual(expect.objectContaining({ mode: "whole-file" }));
    expect(batch.diagnostics).toContainEqual(expect.objectContaining({
      code: "gentle-ai-components-unavailable", severity: "warning",
    }));
  });
  test("uses canonical identity keys and deduplicates a shared Gemini/Antigravity carrier", async () => {
    const home = await tempHome();
    const path = join(home, ".gemini", "GEMINI.md");
    await state(home, {
      installed_agents: ["gemini-cli", "antigravity"], selection_configured: true,
      components: ["persona"], persona: "neutral",
    });
    await put(path, markers("persona", "engram-protocol"));
    const identityInput = input(home, path, ["gemini:global-instructions"]);
    const [provider] = createLocalManagerOwnershipEvidenceProviders({
      home,
      carriers: [
        { targetId: "gemini-cli", identityInput },
        { targetId: "antigravity", identityInput },
      ],
      gentleAiVersionObserver: async () => verified(home), supportedGentleAiVersions: ["2.1.6"],
    });
    const batch = await provider.collect();
    const expectedIdentity = await inspectFilesystemIdentity(identityInput);
    const expectedKey = primaryFilesystemResourceKey(expectedIdentity.resourceKeys);

    expect(expectedKey).toBeDefined();
    expect(new Set(batch.claims.map(({ resourceId }) => resourceId))).toEqual(new Set([expectedKey!]));
    expect(batch.claims.filter(({ mode }) => mode === "whole-file")).toHaveLength(1);
    expect(batch.claims.filter(({ mode }) => mode === "managed-region")).toHaveLength(2);
    expect(batch.sources.filter((source) => source.path === expectedIdentity.canonicalPath)).toHaveLength(1);
    expect(batch.sources).toHaveLength(3); // version, state, shared carrier
  });

  test("reports unknown agents as warnings and scopes explicit implication to supplied carriers", async () => {
    const home = await tempHome();
    const path = join(home, ".codex", "AGENTS.md");
    await state(home, { installed_agents: ["z-agent", "future-agent"], selection_configured: true, components: [], persona: "custom" });
    await put(path, "user content\n");
    const options = {
      home, carriers: [carrier("codex", home, path)], gentleAiVersionObserver: async () => verified(home),
      supportedGentleAiVersions: ["2.1.6"],
    } as const;
    const [warningProvider] = createLocalManagerOwnershipEvidenceProviders(options);
    const [blockingProvider] = createLocalManagerOwnershipEvidenceProviders({
      ...options, implicatedUnknownAgentIds: ["future-agent"],
    });

    const warning = await warningProvider.collect();
    const implicated = await blockingProvider.collect();
    expect(warning.diagnostics.filter(({ code }) => code === "gentle-ai-agent-unknown")
      .map(({ sourcePath, severity }) => [sourcePath, severity]))
      .toEqual([["future-agent", "warning"], ["z-agent", "warning"]]);
    expect(warning.claims).toEqual([]);
    expect(implicated.diagnostics.find(({ sourcePath }) => sourcePath === "future-agent")?.severity).toBe("warning");
    expect(implicated.claims).toContainEqual(expect.objectContaining({ mode: "whole-file" }));
  });

  test("localizes present-manager and version uncertainty to canonical carriers", async () => {
    const cases: Array<{
      name: string; version: (home: string) => GentleAiVersionObservation; stateValue?: unknown;
      expectedState: OwnershipEvidenceState; code: string; expectWhole: boolean;
    }> = [
      { name: "absent manager and state", version: () => ({ status: "absent" }), expectedState: "unavailable", code: "gentle-ai-manager-unavailable", expectWhole: false },
      { name: "verified manager without state", version: (home) => verified(home), expectedState: "verified", code: "gentle-ai-state-unavailable", expectWhole: true },
      { name: "verified manager without provenance", version: () => ({ status: "verified", version: "2.1.6", sources: [] }), stateValue: { installed_agents: [], persona: "custom" }, expectedState: "verified", code: "gentle-ai-version-unverified", expectWhole: true },
      { name: "present unverified manager", version: (home) => ({ status: "present-unverified", version: "2.1.6", sources: [{ path: join(home, "bin", "gentle-ai"), sha256: "unverified" }] }), stateValue: { installed_agents: [], persona: "custom" }, expectedState: "verified", code: "gentle-ai-version-unverified", expectWhole: true },
      { name: "unsupported manager", version: (home) => verified(home, "3.0.0"), stateValue: { installed_agents: [], persona: "custom" }, expectedState: "verified", code: "gentle-ai-version-unsupported", expectWhole: true },
      { name: "malformed state", version: (home) => verified(home), stateValue: { installed_agents: 42 }, expectedState: "verified", code: "gentle-ai-state-malformed", expectWhole: true },
    ];
    for (const item of cases) {
      const home = await tempHome();
      const path = join(home, ".codex", "AGENTS.md");
      if (item.stateValue !== undefined) await state(home, item.stateValue);
      const provider = gentle(home, [carrier("codex", home, path)], async () => item.version(home));
      const batch = await provider.collect();
      expect(batch.state, item.name).toBe(item.expectedState);
      expect(batch.diagnostics, item.name).toContainEqual(expect.objectContaining({
        code: item.code, severity: "warning",
      }));
      expect(batch.diagnostics.every(({ severity }) => severity === "warning"), item.name).toBe(true);
      expect(batch.claims.some(({ mode }) => mode === "whole-file"), item.name).toBe(item.expectWhole);
    }
  });
  test("uses an incompatible compatibility decision conservatively instead of widening version support", async () => {
    const home = await tempHome();
    const path = join(home, ".codex", "AGENTS.md");
    await state(home, { installed_agents: [], persona: "custom" });
    await put(path, "user content\n");
    const incompatible: CompatibilityDecision = {
      status: "incompatible", provenance: { status: "conflicting", version: "3.1.0" },
      gaps: ["contract-fingerprint"], pilot: "no-go",
    };
    const [provider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [carrier("codex", home, path)],
      gentleAiVersionObserver: async () => verified(home, "3.1.0"),
      gentleAiCompatibilityDecision: async () => incompatible,
      supportedGentleAiVersions: ["3.1.0"],
    });
    const batch = await provider.collect();
    expect(batch.claims).toContainEqual(expect.objectContaining({ mode: "whole-file" }));
    expect(batch.diagnostics).toContainEqual(expect.objectContaining({
      code: "gentle-ai-compatibility-incompatible", severity: "warning",
    }));
    const [compatibleProvider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [carrier("codex", home, path)],
      gentleAiVersionObserver: async () => verified(home, "3.1.0"),
      gentleAiCompatibilityDecision: async () => ({
        status: "compatible", provenance: { status: "verified", version: "3.1.0", releaseCommit: "a".repeat(40) }, gaps: [], pilot: "go",
      }),
    });
    expect((await compatibleProvider.collect()).claims).toEqual([]);
    const [missingCommitProvider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [carrier("codex", home, path)],
      gentleAiVersionObserver: async () => verified(home, "3.1.0"),
      gentleAiCompatibilityDecision: async () => ({
        status: "compatible", provenance: { status: "verified", version: "3.1.0" }, gaps: [], pilot: "go",
      }),
    });
    expect((await missingCommitProvider.collect()).claims).toContainEqual(expect.objectContaining({ mode: "whole-file" }));
    const [malformedProvider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [carrier("codex", home, path)],
      gentleAiVersionObserver: async () => verified(home, "3.1.0"),
      gentleAiCompatibilityDecision: async () => ({
        status: "compatible", provenance: { status: "verified", version: "3.1.0" },
        gaps: ["marker-validity"], pilot: "no-go",
      }),
    });
    expect((await malformedProvider.collect()).claims).toContainEqual(expect.objectContaining({ mode: "whole-file" }));
  });
  test("keeps observed regions authoritative without state or installed target", async () => {
    for (const item of [
      { stateValue: undefined, managerPresent: false },
      { stateValue: { installed_agents: [], persona: "custom" }, managerPresent: true },
      { stateValue: { installed_agents: 42 }, managerPresent: false },
    ]) {
      const home = await tempHome();
      const path = join(home, ".codex", "AGENTS.md");
      if (item.stateValue) await state(home, item.stateValue);
      await put(path, markers("engram-protocol"));
      const provider = gentle(home, [carrier("codex", home, path)],
        async () => item.managerPresent ? verified(home) : { status: "absent" });
      const batch = await provider.collect();
      expect(batch.state).toBe("verified");
      expect(batch.claims.some(({ mode }) => mode === "whole-file")).toBe(false);
      expect(batch.claims).toContainEqual(expect.objectContaining({
        mode: "managed-region", regionId: "gentle-ai:engram-protocol",
      }));
    }
  });

  test("aggregates blocked physical aliases deterministically and scopes their collisions", async () => {
    const home = await tempHome();
    const carrierPath = join(home, ".codex", "AGENTS.md");
    const aliasPath = join(home, ".codex", "AGENTS.link.md");
    const disjointPath = join(home, "other", "AGENTS.md");
    await state(home, { installed_agents: [], persona: "custom" });
    await put(carrierPath, markers("engram-protocol"));
    await put(disjointPath, "other\n");
    await symlink(carrierPath, aliasPath);
    const providers = [[carrierPath, aliasPath], [aliasPath, carrierPath]].map((paths) =>
      gentle(home, paths.map((path) => carrier("codex", home, path))));
    const batches = await Promise.all(providers.map((provider) => provider.collect()));
    const projection = (index: number) => JSON.stringify({ claims: batches[index]!.claims, sources: batches[index]!.sources, diagnostics: batches[index]!.diagnostics });
    expect(projection(0)).toBe(projection(1));
    expect(batches[0]!.claims).toContainEqual(expect.objectContaining({ mode: "whole-file" }));
    expect(batches[0]!.diagnostics).toContainEqual(expect.objectContaining({ code:
      "gentle-ai-carrier-identity-unverifiable", severity: "warning", sourcePath: aliasPath }));
    const disjoint = await prepareOwnershipPreflight({ operationId: "disjoint",
      claims: [{ claim: planned("gentlesmith", "whole-file"), identityInput: input(home, disjointPath) }],
    }, { filesystem, evidenceProviders: [providers[0]!] });
    expect(disjoint.outcome).toBe("warn");
    expect(disjoint.prepared).toBeDefined();
    const samePhysical = await prepareOwnershipPreflight({ operationId: "same",
      claims: [{ claim: planned("gentlesmith", "whole-file"), identityInput: input(home, carrierPath) }],
    }, { filesystem, evidenceProviders: [providers[1]!] });
    expect(samePhysical.outcome).toBe("block");
    expect(samePhysical.diagnostics.map(({ code }) => code)).toContain("whole-file-intersection");
  });
  test("keeps carrier evidence authoritative when the binary is absent", async () => {
    const home = await tempHome();
    const path = join(home, ".codex", "AGENTS.md");
    await state(home, { installed_agents: ["codex"], persona: "neutral" });
    await put(path, markers("engram-protocol"));
    const [provider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [carrier("codex", home, path)],
      gentleAiVersionObserver: async () => ({ status: "absent" }), supportedGentleAiVersions: ["2.1.6"],
    });
    const batch = await provider.collect();

    expect(batch.state).toBe("verified");
    expect(batch.claims.map(({ mode }) => mode)).toEqual(["managed-region", "whole-file"]);
    expect(batch.diagnostics).toContainEqual(expect.objectContaining({
      code: "gentle-ai-manager-absent", severity: "warning",
    }));
  });

  test("observes version, state, and carrier again during revalidation", async () => {
    const home = await tempHome();
    const path = join(home, ".codex", "AGENTS.md");
    await state(home, { installed_agents: ["codex"], persona: "neutral" });
    await put(path, "first\n");
    const version = observer(verified(home, "2.1.6", "version-a"), verified(home, "2.1.6", "version-b"));
    const canonicalPath = (await inspectFilesystemIdentity(input(home, path))).canonicalPath;
    const [provider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [carrier("codex", home, path)], gentleAiVersionObserver: version.observe,
      supportedGentleAiVersions: ["2.1.6"],
    });
    const before = await provider.collect();
    await state(home, { installed_agents: ["codex"], persona: "neutral", pending_sync: true });
    await put(path, "second\n");
    const after = await provider.revalidate(before);
    const hashes = (batch: typeof before) => new Map(batch.sources.map((source) => [source.path, source.sha256]));

    expect(version.calls()).toBe(2);
    expect(hashes(after).get(join(home, "bin", "gentle-ai"))).toBe("version-b");
    expect(hashes(after).get(canonicalPath)).not.toBe(hashes(before).get(canonicalPath));
    expect(hashes(after).get(join(home, ".gentle-ai", "state.json")))
      .not.toBe(hashes(before).get(join(home, ".gentle-ai", "state.json")));
  });

  test("canonicalizes reversed provenance without hiding contradictory hashes", async () => {
    const home = await tempHome(); await state(home, { installed_agents: [], persona: "custom" });
    const path = join(home, "bin", "gentle-ai"), rich = { path, sha256: "a", identityKey: "binary:gentle-ai" };
    const plain = { path, sha256: "a" }, alias = { ...rich, path: `${path}.alias` }, conflict = { path, sha256: "b" };
    const provenance = [plain, rich, alias, conflict];
    const observation = (sources: typeof provenance) => ({ status: "verified", version: "2.1.6", sources }) as GentleAiVersionObservation;
    const forward = observation(provenance), reverse = observation([...provenance].reverse());
    const version = observer(forward, reverse, forward, reverse), provider = gentle(home, [], version.observe);
    const before = await provider.collect(), after = await provider.revalidate(before); expect(after).toEqual(before);
    expect(before.sources.filter(({ sha256 }) => sha256 === "a" || sha256 === "b")).toEqual([rich, conflict]);
    const result = await prepareOwnershipPreflight({ operationId: "stable-provenance", claims: [] }, { filesystem, evidenceProviders: [provider] });
    expect(await revalidateOwnershipPreflight(result.prepared!, { filesystem, evidenceProviders: [provider] }))
      .toEqual({ valid: true, diagnostics: [] }); expect(version.calls()).toBe(4);
  });
  test("keeps Claude persona region-scoped when its active marker is not yet observable", async () => {
    const home = await tempHome();
    const path = join(home, ".claude", "CLAUDE.md");
    await state(home, {
      installed_agents: ["claude-code"], selection_configured: true,
      components: ["persona"], persona: "neutral",
    });
    await put(path, `${markers("persona")}\n<!-- BEGIN:SYNAPTIC -->\nunclosed\n`);
    const canonicalPath = (await inspectFilesystemIdentity(input(home, path))).canonicalPath;
    const [provider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [carrier("claude-code", home, path)],
      gentleAiVersionObserver: async () => verified(home), supportedGentleAiVersions: ["2.1.6"],
    });
    expect((await provider.collect()).claims).toEqual([
      expect.objectContaining({ mode: "managed-region", regionId: "gentle-ai:persona" }),
    ]);

    await put(path, "user-owned content\n");
    const unobserved = await provider.collect();
    expect(unobserved.state).toBe("verified");
    expect(unobserved.claims).toEqual([
      expect.objectContaining({ mode: "managed-region", regionId: "gentle-ai:persona" }),
    ]);
    expect(unobserved.diagnostics).toContainEqual(expect.objectContaining({
      code: "gentle-ai-persona-region-unobserved", severity: "warning", sourcePath: canonicalPath,
    }));
  });
  test("turns malformed observed gentle-ai markers into a carrier-scoped whole claim", async () => {
    const home = await tempHome();
    const path = join(home, ".codex", "AGENTS.md");
    await put(path, "<!-- gentle-ai:engram-protocol -->\nunclosed\n");
    const provider = gentle(home, [carrier("codex", home, path)], async () => ({ status: "absent" }));
    const batch = await provider.collect();
    expect(batch.state).toBe("verified");
    expect(batch.claims).toEqual([expect.objectContaining({ mode: "whole-file" })]);
    expect(batch.diagnostics).toContainEqual(expect.objectContaining({
      code: "gentle-ai-regions-malformed", severity: "warning",
    }));
    expect(batch.diagnostics.every(({ severity }) => severity === "warning")).toBe(true);
  });

  test("treats prose-only Synaptic setup as warning-only inventory", async () => {
    const home = await tempHome();
    const setup = join(home, ".synaptic", "harness", "setup", "codex.md");
    await put(setup, "Bridge location: ~/.codex/AGENTS.md\n");
    const [, provider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [], gentleAiVersionObserver: async () => ({ status: "absent" }),
      synapticSetupPaths: [setup],
    });
    const before = await provider.collect();

    expect(before.state).toBe("verified");
    expect(before.claims).toEqual([]);
    expect(before.diagnostics).toContainEqual(expect.objectContaining({
      code: "synaptic-setup-inventory-unparsed", severity: "warning", sourcePath: setup,
    }));
    await put(setup, "Bridge location changed\n");
    expect((await provider.revalidate(before)).sources[0]?.sha256).not.toBe(before.sources[0]?.sha256);
  });

  // PR7b-B acceptance: exact markers own regions; setup prose remains non-authoritative inventory.
  test("claims exact Synaptic regions and treats setup prose as inventory only", async () => {
    const home = await tempHome();
    const path = join(home, ".codex", "AGENTS.md");
    const setup = join(home, ".synaptic", "harness", "setup", "codex.md");
    await put(path, "<!-- BEGIN:SYNAPTIC -->\nbridge\n<!-- END:SYNAPTIC -->\n<!-- BEGIN:SYNAPTIC-RULES -->\nrules\n<!-- END:SYNAPTIC-RULES -->\n");
    await put(setup, "Bridge location: ~/.codex/AGENTS.md\n");
    const [, provider] = createLocalManagerOwnershipEvidenceProviders({
      home, carriers: [], gentleAiVersionObserver: async () => ({ status: "absent" }),
      synapticCarrierInputs: [input(home, path)], synapticSetupPaths: [setup],
    } as Parameters<typeof createLocalManagerOwnershipEvidenceProviders>[0]);
    const batch = await provider.collect();

    expect(batch.state).toBe("verified");
    expect(batch.claims.map((claim) => claim.mode === "managed-region" ? claim.regionId : ""))
      .toEqual(["synaptic:document", "synaptic:rules"]);
    expect(batch.diagnostics).toContainEqual(expect.objectContaining({
      code: "synaptic-setup-inventory-unparsed", severity: "warning", sourcePath: setup,
    }));
    expect(batch.portableClaims).toEqual([]);
  });

  test("blocks malformed intersecting Synaptic markers without globally blocking setup inventory", async () => {
    const home = await tempHome();
    const path = join(home, ".codex", "AGENTS.md");
    const setup = join(home, ".synaptic", "harness", "setup", "codex.md");
    await put(path, "<!-- BEGIN:SYNAPTIC -->\nunclosed\n");
    await put(setup, "arbitrary human prose\n");
    const base = {
      home, carriers: [], gentleAiVersionObserver: async () => ({ status: "absent" } as const),
      synapticSetupPaths: [setup],
    };
    const [, setupOnly] = createLocalManagerOwnershipEvidenceProviders(base);
    const [, malformed] = createLocalManagerOwnershipEvidenceProviders({
      ...base, synapticCarrierInputs: [input(home, path)],
    } as Parameters<typeof createLocalManagerOwnershipEvidenceProviders>[0]);
    const canonicalPath = (await inspectFilesystemIdentity(input(home, path))).canonicalPath;

    expect((await setupOnly.collect()).diagnostics.every(({ severity }) => severity === "warning")).toBe(true);
    expect((await malformed.collect()).diagnostics).toContainEqual(expect.objectContaining({
      code: "synaptic-region-malformed", severity: "block", sourcePath: canonicalPath,
    }));
  });
});
