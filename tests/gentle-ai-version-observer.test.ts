import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { createGentleAiVersionObserver } from "../src/adapters/gentle-ai-version-observer";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));
async function root() {
  const value = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-gentle-ai-version-")));
  roots.push(value);
  return value;
}
function receipt(version = "2.1.6", patch: Record<string, unknown> = {}) {
  return JSON.stringify({ source: { tap: "gentleman-programming/tap", spec: "stable",
    versions: { stable: version }, ...patch } });
}
async function brew(version = "2.1.6") {
  const base = await root(), pathDir = join(base, "path"), shimDir = join(base, "shims");
  const versionDir = join(base, "Cellar", "gentle-ai", version);
  const binary = join(versionDir, "bin", "gentle-ai"), launcher = join(pathDir, "gentle-ai");
  const shim = join(shimDir, "gentle-ai"), receiptPath = join(versionDir, "INSTALL_RECEIPT.json");
  const sentinel = join(base, "executed");
  await Promise.all([mkdir(dirname(binary), { recursive: true }), mkdir(pathDir), mkdir(shimDir)]);
  await writeFile(binary, `#!/bin/sh\nprintf executed > ${JSON.stringify(sentinel)}\n`);
  await chmod(binary, 0o755);
  await writeFile(receiptPath, receipt(version));
  await symlink(relative(shimDir, binary), shim);
  await symlink(relative(pathDir, shim), launcher);
  return { root: base, pathDir, launcher, shim, binary, receipt: receiptPath, sentinel };
}
type Observation = Awaited<ReturnType<ReturnType<typeof createGentleAiVersionObserver>>>;
const observe = (path: string | undefined, cwd: string, io = {}) =>
  createGentleAiVersionObserver({ path, cwd, io })();
const source = (value: Observation, path: string) =>
  value.status === "absent" ? undefined : value.sources.find((item) => item.path === path);

describe("gentle-ai filesystem version observer", () => {
  test("honors PATH absence, empty entries, and first-present shadowing", async () => {
    const cwd = await root(), missing = join(cwd, "missing");
    expect(await observe(missing, cwd)).toEqual({ status: "absent" });
    const direct = join(cwd, "gentle-ai");
    await writeFile(direct, "#!/bin/sh\nexit 0\n");
    await chmod(direct, 0o755);
    const emptyEntry = await observe(`${delimiter}${missing}`, cwd);
    expect(emptyEntry.status).toBe("present-unverified");
    expect(source(emptyEntry, direct)).toBeDefined();
    const valid = await brew();
    const shadowed = await observe(`${cwd}${delimiter}${valid.pathDir}`, cwd);
    expect(source(shadowed, direct)).toBeDefined();
    expect(source(shadowed, valid.launcher)).toBeUndefined();
  });

  test("verifies complete Homebrew provenance without executing it", async () => {
    const fixture = await brew(), result = await observe(fixture.pathDir, fixture.root);
    expect(result).toMatchObject({ status: "verified", version: "2.1.6" });
    expect(result.status === "verified" && result.provenance).toEqual({
      status: "verified", version: "2.1.6", evidence: "homebrew-install-receipt",
    });
    expect(result.status === "absent" ? [] : result.sources.map(({ path }) => path).sort())
      .toEqual([fixture.launcher, fixture.shim, fixture.binary, fixture.receipt].sort());
    expect(result.status !== "absent" && result.sources.every(({ sha256, identityKey }) =>
      /^[a-f0-9]{64}$/.test(sha256) && identityKey?.startsWith("inode:"))).toBe(true);
    expect(existsSync(fixture.sentinel)).toBe(false);
  });

  test("keeps provenance when receipts are missing, malformed, or mismatched", async () => {
    const changes: (undefined | string | Record<string, unknown>)[] = [
      undefined, "{bad", { tap: "other/tap" }, { spec: "head" }, { versions: { stable: "2.1.5" } },
    ];
    for (const change of changes) {
      const fixture = await brew();
      if (change === undefined) await rm(fixture.receipt);
      else await writeFile(fixture.receipt, typeof change === "string" ? change : receipt("2.1.6", change));
      const result = await observe(fixture.pathDir, fixture.root);
      expect(result).toMatchObject({ status: "present-unverified", version: "2.1.6" });
      expect(source(result, fixture.binary)).toBeDefined();
      if (change !== undefined) expect(source(result, fixture.receipt)).toBeDefined();
    }
  });

  test("retains raw provenance for dangling, looping, and non-UTF8 links", async () => {
    const cwd = await root(), danglingDir = join(cwd, "dangling"), loopDir = join(cwd, "loop");
    const rawDir = join(cwd, "raw");
    await Promise.all([mkdir(danglingDir), mkdir(loopDir), mkdir(rawDir)]);
    const dangling = join(danglingDir, "gentle-ai");
    await symlink("missing", dangling);
    expect(source(await observe(danglingDir, cwd), dangling)).toBeDefined();
    const first = join(loopDir, "gentle-ai"), second = join(loopDir, "other");
    await symlink("other", first); await symlink("gentle-ai", second);
    const loop = await observe(loopDir, cwd);
    expect(loop.status === "absent" ? [] : loop.sources.map(({ path }) => path).sort())
      .toEqual([first, second].sort());
    const raw = Buffer.from([0x2e, 0x2f, 0xff]), rawLink = join(rawDir, "gentle-ai");
    await symlink(raw, rawLink);
    const unsafe = await observe(rawDir, cwd);
    expect(unsafe.status).toBe("present-unverified");
    expect(source(unsafe, rawLink)?.sha256).toBe(createHash("sha256").update(raw).digest("hex"));
  });

  test("uses effective X_OK and rejects nonregular targets", async () => {
    const fixture = await brew();
    await chmod(fixture.binary, 0o401);
    expect((await observe(fixture.pathDir, fixture.root)).status).toBe("present-unverified");
    const cwd = await root(), pathDir = join(cwd, "path");
    await mkdir(join(pathDir, "gentle-ai"), { recursive: true });
    expect((await observe(pathDir, cwd)).status).toBe("present-unverified");
  });

  test("snapshots intermediate symlinks while validating the physical Cellar path", async () => {
    const fixture = await brew(), prefix = join(fixture.root, "prefix");
    await symlink(fixture.root, prefix); await rm(fixture.shim);
    await symlink(relative(dirname(fixture.shim), join(prefix, "Cellar", "gentle-ai", "2.1.6",
      "bin", "gentle-ai")), fixture.shim);
    const result = await observe(fixture.pathDir, fixture.root);
    expect(result.status).toBe("verified");
    expect(source(result, prefix)).toBeDefined();
  });

  test("walks a parent component after an intermediate symlink physically", async () => {
    const fixture = await brew();
    const elsewhere = join(fixture.root, "elsewhere");
    const physicalBinary = join(elsewhere, "Cellar", "gentle-ai", "2.1.6", "bin", "gentle-ai");
    await mkdir(join(elsewhere, "deep"), { recursive: true });
    await mkdir(dirname(physicalBinary), { recursive: true });
    await writeFile(physicalBinary, "#!/bin/sh\nexit 0\n");
    await chmod(physicalBinary, 0o755);
    await symlink(join(elsewhere, "deep"), join(fixture.root, "link"));
    const pathDir = join(fixture.root, "path2");
    await mkdir(pathDir);
    await symlink("../link/../Cellar/gentle-ai/2.1.6/bin/gentle-ai", join(pathDir, "gentle-ai"));

    const result = await observe(pathDir, fixture.root);
    expect(result.status).toBe("present-unverified");
    expect(source(result, physicalBinary)).toBeDefined();
    expect(source(result, fixture.binary)).toBeUndefined();
  });

  test("detects candidate, ctime, and end-of-observation drift", async () => {
    const candidate = await brew(); let candidateChanged = false;
    const candidateResult = await observe(candidate.pathDir, candidate.root, { readlink: async (path: string) => {
      const raw = await readlink(path, { encoding: "buffer" });
      if (path === candidate.launcher && !candidateChanged) {
        candidateChanged = true; await rm(path); await symlink(raw.toString("utf8"), path);
      }
      return raw;
    } });
    expect(candidateChanged && candidateResult.status === "present-unverified").toBe(true);

    const ctime = await brew(), before = await lstat(ctime.binary); let ctimeChanged = false;
    const ctimeResult = await observe(ctime.pathDir, ctime.root, { readFile: async (path: string) => {
      const bytes = await readFile(path);
      if (path === ctime.binary && !ctimeChanged) {
        ctimeChanged = true; await Bun.sleep(5); await chmod(path, 0o755);
      }
      return bytes;
    } });
    const after = await lstat(ctime.binary);
    expect([after.mode, after.mtimeMs, after.ctimeMs === before.ctimeMs])
      .toEqual([before.mode, before.mtimeMs, false]);
    expect(ctimeResult.status).toBe("present-unverified");

    const final = await brew(); let finalChanged = false;
    const finalResult = await observe(final.pathDir, final.root, { readFile: async (path: string) => {
      const bytes = await readFile(path);
      if (path === final.receipt && !finalChanged) {
        finalChanged = true; const target = await readlink(final.launcher);
        await rm(final.launcher); await symlink(target, final.launcher);
      }
      return bytes;
    } });
    expect(finalChanged && finalResult.status === "present-unverified").toBe(true);
  });

  test("tracks source changes and rejects invalid SemVer even with matching receipts", async () => {
    const fixture = await brew(), initial = await observe(fixture.pathDir, fixture.root);
    const before = [source(initial, fixture.launcher), source(initial, fixture.binary), source(initial, fixture.receipt)];
    await rm(fixture.launcher); await symlink(fixture.shim, fixture.launcher);
    const link = await observe(fixture.pathDir, fixture.root);
    await writeFile(fixture.binary, "#!/bin/sh\nexit 0\n# changed\n"); await chmod(fixture.binary, 0o755);
    const binary = await observe(fixture.pathDir, fixture.root);
    await writeFile(fixture.receipt, `${receipt()}\n`);
    const changedReceipt = await observe(fixture.pathDir, fixture.root);
    expect([source(link, fixture.launcher), source(binary, fixture.binary)?.sha256,
      source(changedReceipt, fixture.receipt)?.sha256])
      .not.toEqual([before[0], before[1]?.sha256, before[2]?.sha256]);
    expect(existsSync(fixture.sentinel)).toBe(false);
    for (const version of ["01.2.3", "1.02.3", "1.2.03", "1.2.3-01", "1.2.3-alpha..1",
      "1.2.3-", "1.2.3+", "1.2.3+build..1", "v1.2.3", "1.2"]) {
      const invalid = await brew(version);
      expect((await observe(invalid.pathDir, invalid.root)).status).toBe("present-unverified");
    }
  });
});
