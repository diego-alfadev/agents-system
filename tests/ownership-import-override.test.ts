import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { authorizeImportOwnershipOverride } from "../src/adapters/file-ownership-audit";
import { readStableImportSource } from "../src/adapters/import-source-file";
import type { OwnershipClaim } from "../src/domain/ownership";

const repo = join(import.meta.dir, "..");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "gentlesmith-override-"));
  roots.push(value);
  return value;
}

const claim = (claimId: string, path: string): OwnershipClaim => ({
  claimId, ownerId: "external:test", resourceId: path,
  ancestorResourceIds: [], mode: "whole-file",
});
const mode = async (path: string): Promise<number> => (await lstat(path)).mode & 0o777;
const absent = async (path: string): Promise<boolean> => access(path).then(() => false, () => true);

describe("audited import ownership override", () => {
  test("writes a claim/hash-bound create-only 0600 receipt", async () => {
    const base = await root();
    const sourcePath = join(base, "AGENTS.md");
    const auditRoot = join(base, "runtime/audit/ownership-overrides");
    await writeFile(sourcePath, "# Source\n");
    const { snapshot } = await readStableImportSource(sourcePath);
    const input = {
      token: `foreign-source@${snapshot.sha256}`,
      reason: "Explicitly migrate the reviewed generated source.",
      claim: claim("foreign-source", sourcePath),
      source: snapshot,
      auditRoot,
      trustedRoot: base,
      operationId: "import-001",
      now: new Date("2026-07-17T00:00:00.000Z"),
    };
    const result = await authorizeImportOwnershipOverride(input);

    expect(result.path).toBe(join(auditRoot, "import-001.json"));
    expect(await mode(auditRoot)).toBe(0o700);
    expect(await mode(result.path!)).toBe(0o600);
    expect(JSON.parse(await readFile(result.path!, "utf8"))).toEqual(
      expect.objectContaining({
        claimId: "foreign-source",
        sourceSha256: snapshot.sha256,
        reason: input.reason,
      }),
    );
    await expect(authorizeImportOwnershipOverride(input)).rejects.toThrow();
  });

  test("rejects mismatch, drift, and unsafe audit paths before a receipt", async () => {
    const base = await root();
    const sourcePath = join(base, "AGENTS.md");
    const auditRoot = join(base, "runtime/audit/ownership-overrides");
    await writeFile(sourcePath, "# Source\n");
    const { snapshot } = await readStableImportSource(sourcePath);
    const common = {
      reason: "Reviewed migration.", claim: claim("foreign-source", sourcePath),
      source: snapshot, auditRoot, trustedRoot: base, operationId: "blocked",
    };

    await expect(authorizeImportOwnershipOverride({
      ...common, token: `wrong@${snapshot.sha256}`,
    })).rejects.toThrow("does not match");
    await writeFile(sourcePath, "# Changed\n");
    await expect(authorizeImportOwnershipOverride({
      ...common, token: `foreign-source@${snapshot.sha256}`,
    })).rejects.toThrow("changed after planning");
    expect(await absent(auditRoot)).toBe(true);

    const current = (await readStableImportSource(sourcePath)).snapshot;
    await mkdir(join(base, "outside"));
    await symlink(join(base, "outside"), join(base, "runtime"));
    await expect(authorizeImportOwnershipOverride({
      ...common,
      source: current,
      token: `foreign-source@${current.sha256}`,
    })).rejects.toThrow("Unsafe ownership audit path");
  });

  test("CLI rejects force, guides the exact token, then records and commits an override", async () => {
    const base = await root();
    const home = join(base, "home");
    const runtime = join(base, "runtime");
    const sourcePath = join(base, "AGENTS.md");
    const outDir = join(base, "profile");
    await Promise.all([mkdir(home), mkdir(runtime)]);
    const content = [
      "# Personal profile", "", "## Persona", "", "Be precise.", "",
      "<!-- gentle-ai-overlay:gentlesmith -->", "generated", "<!-- /gentle-ai-overlay:gentlesmith -->", "",
    ].join("\n");
    await writeFile(sourcePath, content);
    const sha = createHash("sha256").update(content).digest("hex");
    const claimId = `import-source:${sha.slice(0, 16)}`;
    const env = { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, NO_COLOR: "1" };
    const run = (extra: string[]) => Bun.spawnSync([
      process.execPath, join(repo, "bin/distribute.ts"), "import", "portable",
      "--source", sourcePath, "--out", outDir, ...extra,
    ], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });

    const forced = run(["--force"]);
    expect(forced.exitCode).not.toBe(0);
    expect(forced.stderr.toString()).toContain("--force cannot bypass import ownership");

    const blocked = run([]);
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr.toString()).toContain(`${claimId}@${sha}`);
    expect(await absent(outDir)).toBe(true);

    const applied = run([
      "--ownership-override", `${claimId}@${sha}`,
      "--override-reason", "Reviewed migration into a portable source profile.",
    ]);
    expect(applied.stderr.toString()).toBe("");
    expect(applied.exitCode).toBe(0);
    expect(await readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).toContain("name: portable");
    const receipts = await readdir(join(runtime, "audit/ownership-overrides"));
    expect(receipts).toHaveLength(1);
    expect(await mode(join(runtime, "audit/ownership-overrides", receipts[0]!))).toBe(0o600);
  });
});
