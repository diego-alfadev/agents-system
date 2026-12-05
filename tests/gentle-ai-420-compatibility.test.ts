import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createGentleAiVersionObserver } from "../src/adapters/gentle-ai-version-observer";
import {
  createLocalManagerOwnershipEvidenceProviders,
  parseGentleAiState,
} from "../src/adapters/local-manager-ownership-evidence";
import { SUPPORTED_GENTLE_AI_VERSIONS } from "../src/domain/gentle-ai-compatibility";
import { createTargetDefinition } from "../src/application/target-registration";

interface ReleaseFixture {
  description: string;
  version: string;
  releaseCommit: string;
  releaseUrl: string;
  receipt: Record<string, unknown>;
  state: Record<string, unknown>;
  carrier: string;
}

const repo = join(import.meta.dir, "..");
const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function releaseFixture(): Promise<ReleaseFixture> {
  return JSON.parse(await readFile(
    new URL("./fixtures/gentle-ai-compatibility/4.2.0.json", import.meta.url), "utf8",
  ));
}

async function homebrewInstall(options: {
  version?: string;
  receipt?: string | false;
  state?: string | false;
} = {}) {
  const fixture = await releaseFixture();
  const version = options.version ?? fixture.version;
  const home = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-gentle-ai-420-")));
  homes.push(home);
  const versionRoot = join(home, "Cellar", "gentle-ai", version);
  const binary = join(versionRoot, "bin", "gentle-ai");
  const receipt = join(versionRoot, "INSTALL_RECEIPT.json");
  const pathDirectory = join(home, "path");
  const launcher = join(pathDirectory, "gentle-ai");
  const state = join(home, ".gentle-ai", "state.json");
  const carrier = join(home, ".claude", "CLAUDE.md");
  const sentinel = join(home, "executed");
  for (const directory of [dirname(binary), pathDirectory, dirname(state), dirname(carrier)]) {
    await mkdir(directory, { recursive: true });
  }
  // This synthetic executable detects accidental invocation; it is not vendor code.
  await writeFile(binary, `#!/bin/sh\nprintf executed > ${JSON.stringify(sentinel)}\n`);
  await chmod(binary, 0o755);
  if (options.receipt !== false) {
    await writeFile(receipt, options.receipt ?? JSON.stringify({
      source: { tap: "gentleman-programming/tap", spec: "stable", versions: { stable: version } },
    }));
  }
  if (options.state !== false) await writeFile(state, options.state ?? JSON.stringify(fixture.state));
  await writeFile(carrier, fixture.carrier);
  await symlink(relative(pathDirectory, binary), launcher);
  const observe = createGentleAiVersionObserver({ path: pathDirectory, cwd: home });
  return { fixture, home, version, binary, receipt, pathDirectory, launcher, state, carrier, sentinel, observe };
}

type Install = Awaited<ReturnType<typeof homebrewInstall>>;

async function collectClaude(install: Install, supportedGentleAiVersions?: readonly string[]) {
  const [provider] = createLocalManagerOwnershipEvidenceProviders({
    home: install.home,
    carriers: [{
      targetId: "claude-code",
      identityInput: {
        lexicalPath: install.carrier, home: install.home, cwd: install.home, caseMode: "sensitive",
        allowedRoot: install.home, semanticAliasIds: [],
      },
    }],
    gentleAiVersionObserver: install.observe,
    ...(supportedGentleAiVersions ? { supportedGentleAiVersions } : {}),
  });
  return provider.collect();
}

const codes = (batch: { diagnostics: readonly { code: string }[] }) => batch.diagnostics.map(({ code }) => code);
const wholeFile = (batch: { claims: readonly { ownerId: string; mode: string }[] }) =>
  batch.claims.some(({ ownerId, mode }) => ownerId === "gentle-ai" && mode === "whole-file");

describe("Gentle AI 4.2.0 installation evidence", () => {
  test("recognizes the receipt without certifying behavior or orphaning a custom persona", async () => {
    const fixture = await releaseFixture();
    expect(fixture.version).toBe("4.2.0");
    expect(fixture.releaseCommit).toBe("4acaf4241beae1e0c977c92dfe406a270f8d40de");
    expect(fixture.releaseUrl).toBe("https://github.com/Gentleman-Programming/gentle-ai/releases/tag/v4.2.0");
    expect(fixture.description).toContain("not behavioral certification");

    const install = await homebrewInstall({ receipt: JSON.stringify(fixture.receipt) });
    const { binary, receipt, state, carrier, launcher, sentinel } = install;
    const paths = [binary, receipt, state, carrier];
    const before = await Promise.all(paths.map(async (path) => ({
      bytes: await readFile(path), mode: (await lstat(path)).mode,
    })));
    const linkBefore = await readlink(launcher);

    const observation = await install.observe();
    expect(observation.status).toBe("verified");
    if (observation.status !== "verified") throw new Error("Expected verified installation evidence");
    expect(observation.version).toBe(fixture.version);
    // Release metadata in a fixture must not become a receipt's behavioral attestation.
    expect(observation.provenance).toEqual({
      status: "verified", version: fixture.version, evidence: "homebrew-install-receipt",
    });
    expect(observation.sources.map(({ path }) => path).sort()).toEqual([launcher, binary, receipt].sort());
    expect(observation.sources.every(({ sha256, identityKey }) =>
      /^[a-f0-9]{64}$/.test(sha256) && identityKey?.startsWith("inode:"))).toBe(true);
    expect(parseGentleAiState(await readFile(state, "utf8"))?.persona).toBe("custom");

    const batch = await collectClaude(install);
    // Verified collection is not approval of upstream behavior or retirement authority.
    expect(batch.state).toBe("verified");
    expect(batch.providerVersion).toBe(fixture.version);
    expect(codes(batch)).toEqual(expect.arrayContaining([
      "gentle-ai-version-unsupported", "gentle-ai-persona-contract-unverified",
    ]));
    expect(codes(batch)).not.toContain("gentle-ai-persona-orphaned");
    expect(batch.claims).toContainEqual(expect.objectContaining({
      ownerId: "gentle-ai", mode: "managed-region", regionId: "gentle-ai:persona",
    }));

    for (const [index, path] of paths.entries()) {
      expect(await readFile(path)).toEqual(before[index]!.bytes);
      expect((await lstat(path)).mode).toBe(before[index]!.mode);
    }
    expect(await readlink(launcher)).toBe(linkBefore);
    expect(existsSync(sentinel)).toBe(false);
  });

  test("a receipt-verified 4.2.0 with a custom persona yields only region claims under the shared list", async () => {
    const install = await homebrewInstall();
    expect(await install.observe()).toMatchObject({ status: "verified", version: "4.2.0" });
    const batch = await collectClaude(install, SUPPORTED_GENTLE_AI_VERSIONS);
    expect(batch.state).toBe("verified");
    expect(wholeFile(batch)).toBe(false);
    expect(batch.claims.filter(({ ownerId }) => ownerId === "gentle-ai")).toEqual([
      expect.objectContaining({ mode: "managed-region", regionId: "gentle-ai:persona" }),
    ]);
    expect(codes(batch)).not.toContain("gentle-ai-version-unsupported");
    // Supporting the version does not attest persona retirement behavior.
    expect(codes(batch)).toContain("gentle-ai-persona-contract-unverified");
    expect(codes(batch)).not.toContain("gentle-ai-persona-orphaned");
    expect(existsSync(install.sentinel)).toBe(false);
  });

  test("a 4.2.0 binary without a valid Homebrew receipt keeps the whole-file claim", async () => {
    for (const receipt of [false, "{}"] as const) {
      const install = await homebrewInstall({ receipt });
      expect(await install.observe()).toMatchObject({ status: "present-unverified", version: "4.2.0" });
      const batch = await collectClaude(install, SUPPORTED_GENTLE_AI_VERSIONS);
      expect(wholeFile(batch)).toBe(true);
      expect(codes(batch)).toContain("gentle-ai-version-unverified");
      expect(existsSync(install.sentinel)).toBe(false);
    }
  });

  test("a receipt-verified but unlisted version keeps the whole-file claim", async () => {
    for (const version of ["3.0.0", "4.5.0"]) {
      const install = await homebrewInstall({ version });
      expect(await install.observe()).toMatchObject({ status: "verified", version });
      const batch = await collectClaude(install, SUPPORTED_GENTLE_AI_VERSIONS);
      expect(wholeFile(batch)).toBe(true);
      expect(codes(batch)).toContain("gentle-ai-version-unsupported");
    }
  });

  test("a receipt-verified 4.2.0 without readable state keeps the whole-file claim", async () => {
    for (const state of [false, "{not json", JSON.stringify({ installed_agents: ["claude-code"], persona: "unknown-persona" })] as const) {
      const install = await homebrewInstall({ state });
      expect(await install.observe()).toMatchObject({ status: "verified", version: "4.2.0" });
      const batch = await collectClaude(install, SUPPORTED_GENTLE_AI_VERSIONS);
      expect(wholeFile(batch)).toBe(true);
      expect(codes(batch).some((code) => code.startsWith("gentle-ai-state-"))).toBe(true);
    }
  });
});

describe("Profile v1 preview with a receipt-verified Gentle AI 4.2.0", () => {
  async function previewClaude(version?: string) {
    const install = await homebrewInstall(version ? { version } : {});
    const runtime = join(install.home, "runtime");
    const bundle = join(install.home, "bundle");
    await mkdir(join(runtime, "targets"), { recursive: true });
    await mkdir(bundle);
    const profile = join(bundle, "gentlesmith.profile.yaml");
    await writeFile(profile, "schemaVersion: 1\nname: sample\nartifacts: []\ntargets:\n  claude:\n    adapter: markdown-managed-block\n");
    await createTargetDefinition(runtime, "claude", Buffer.from([
      "agent: claude", "profile: old", `destination: ${JSON.stringify(install.carrier)}`,
      "mode: managed-block", "enabled: true", "",
    ].join("\n")));
    const before = await readFile(install.carrier);
    const result = Bun.spawnSync({
      cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "preview", "--profile", profile, "--target", "claude", "--json"],
      cwd: install.home,
      // Only the fixture directory is on PATH so the host's own gentle-ai cannot influence the result.
      env: { ...process.env, HOME: install.home, GENTLESMITH_HOME: runtime, PATH: install.pathDirectory },
      stdout: "pipe", stderr: "pipe",
    });
    expect(await readFile(install.carrier)).toEqual(before);
    expect(existsSync(install.sentinel)).toBe(false);
    return result;
  }

  test("plans a change next to well-formed gentle-ai regions instead of blocking the whole file", async () => {
    const result = await previewClaude();
    expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
    const report = JSON.parse(result.stdout.toString());
    expect(report.conflicts.join(" ")).not.toContain("whole-file-intersection");
    expect(report.conflicts).toEqual([]);
    expect(report.changes.length).toBeGreaterThan(0);
    expect(report.previewHash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("still blocks the whole file for a receipt-verified but unlisted version", async () => {
    const result = await previewClaude("4.5.0");
    const report = JSON.parse(result.stdout.toString());
    expect(report.changes).toEqual([]);
    expect(report.conflicts.join(" ")).toContain("whole-file-intersection");
  });
});
