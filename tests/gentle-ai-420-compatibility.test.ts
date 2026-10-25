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

interface ReleaseFixture {
  description: string;
  version: string;
  releaseCommit: string;
  releaseUrl: string;
  receipt: Record<string, unknown>;
  state: Record<string, unknown>;
  carrier: string;
}

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

describe("Gentle AI 4.2.0 installation evidence", () => {
  test("recognizes the receipt without certifying behavior or orphaning a custom persona", async () => {
    const fixture: ReleaseFixture = JSON.parse(await readFile(
      new URL("./fixtures/gentle-ai-compatibility/4.2.0.json", import.meta.url), "utf8",
    ));
    expect(fixture.version).toBe("4.2.0");
    expect(fixture.releaseCommit).toBe("4acaf4241beae1e0c977c92dfe406a270f8d40de");
    expect(fixture.releaseUrl).toBe("https://github.com/Gentleman-Programming/gentle-ai/releases/tag/v4.2.0");
    expect(fixture.description).toContain("not behavioral certification");

    const home = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-gentle-ai-420-")));
    homes.push(home);
    const versionRoot = join(home, "Cellar", "gentle-ai", fixture.version);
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
    await writeFile(receipt, JSON.stringify(fixture.receipt));
    await writeFile(state, JSON.stringify(fixture.state));
    await writeFile(carrier, fixture.carrier);
    await symlink(relative(pathDirectory, binary), launcher);
    const paths = [binary, receipt, state, carrier];
    const before = await Promise.all(paths.map(async (path) => ({
      bytes: await readFile(path), mode: (await lstat(path)).mode,
    })));
    const linkBefore = await readlink(launcher);

    const observe = createGentleAiVersionObserver({ path: pathDirectory, cwd: home });
    const observation = await observe();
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

    const [provider] = createLocalManagerOwnershipEvidenceProviders({
      home,
      carriers: [{
        targetId: "claude-code",
        identityInput: {
          lexicalPath: carrier, home, cwd: home, caseMode: "sensitive",
          allowedRoot: home, semanticAliasIds: [],
        },
      }],
      gentleAiVersionObserver: observe,
    });
    const batch = await provider.collect();
    // Verified collection is not approval of upstream behavior or retirement authority.
    expect(batch.state).toBe("verified");
    expect(batch.providerVersion).toBe(fixture.version);
    expect(batch.diagnostics.map(({ code }) => code)).toEqual(expect.arrayContaining([
      "gentle-ai-version-unsupported", "gentle-ai-persona-contract-unverified",
    ]));
    expect(batch.diagnostics.some(({ code }) => code === "gentle-ai-persona-orphaned")).toBe(false);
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
});
