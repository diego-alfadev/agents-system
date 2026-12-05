import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { retireManualClaudePersona, rollbackProfileMigration } from "../src/application/profile-migration";

const marker = "<!-- gentle-ai:persona -->\nOld external persona.\n<!-- /gentle-ai:persona -->";
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

async function fixture(source: Uint8Array | string = `Prefix.  \n${marker}\nSuffix.  \n`) {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith manual persona;$ -"));
  const homeDir = join(root, "home");
  const runtimeHome = join(root, "runtime");
  const sourcePath = join(homeDir, ".claude", "CLAUDE.md");
  await mkdir(join(homeDir, ".claude"), { recursive: true });
  await Bun.write(sourcePath, source);
  return { root, homeDir, runtimeHome, sourcePath, source: Buffer.from(source) };
}

function runCoach(homeDir: string, runtimeHome: string, ...args: string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", join(import.meta.dir, "..", "bin", "distribute.ts"), "coach", ...args],
    env: { ...process.env, HOME: homeDir, GENTLESMITH_HOME: runtimeHome, PATH: "" },
    stdout: "pipe", stderr: "pipe",
  });
}

describe("draft-independent manual Claude persona retirement", () => {
  test("previews exact selected bytes and applies only with bound confirmation, backup, rollback and idempotence", async () => {
    const source = Buffer.concat([Buffer.from("\uFEFFPrefix.  \n"), Buffer.from(marker),
      Buffer.from("\nSuffix.  \n<!-- gentle-ai:engram-protocol -->\nKeep foreign bytes.\n<!-- /gentle-ai:engram-protocol -->\n"),
      Buffer.from([0xff])]);
    const f = await fixture(source);
    try {
      const input = { homeDir: f.homeDir, runtimeHome: f.runtimeHome, selectedRegion: "gentle-ai:persona" } as const;
      const preview = await retireManualClaudePersona({ ...input, apply: false });
      const expected = Buffer.concat([source.subarray(0, source.indexOf(marker)), source.subarray(source.indexOf(marker) + Buffer.byteLength(marker))]);
      expect(preview.previewBytes).toEqual(expected);
      expect(preview.selectedBytes).toEqual(Buffer.from(marker));
      expect(preview.sourceSha256).toBe(digest(source));
      expect(preview.selectedSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(preview.previewSha256).toBe(digest(expected));
      expect(preview.sourcePath).toBe(await realpath(f.sourcePath));
      expect(await readFile(preview.previewPath)).toEqual(expected);
      expect(await readFile(f.sourcePath)).toEqual(source);
      const cli = runCoach(f.homeDir, f.runtimeHome, "retire-persona", "--select", "gentle-ai:persona");
      expect([cli.exitCode, cli.stderr.toString()]).toEqual([0, ""]);
      expect(cli.stdout.toString()).toContain("may recreate this region");
      expect(cli.stdout.toString()).toContain("Exact deleted bytes");
      expect(cli.stdout.toString()).toContain("--confirm-selected-sha");
      expect(cli.stdout.toString()).not.toContain("--from");
      const confirm = { ...input, apply: true, expectedSourceSha: preview.sourceSha256,
        expectedPreviewSha: preview.previewSha256, expectedSelectedSha: preview.selectedSha256 };
      await expect(retireManualClaudePersona({ ...input, apply: true, expectedSourceSha: preview.sourceSha256,
        expectedPreviewSha: preview.previewSha256 })).rejects.toThrow("--confirm-selected-sha");
      await Bun.write(preview.previewPath, "tampered");
      await expect(retireManualClaudePersona(confirm)).rejects.toThrow("stored preview");
      await Bun.write(preview.previewPath, expected);
      const applied = await retireManualClaudePersona(confirm);
      expect(applied.applied).toBe(true);
      expect(await readFile(f.sourcePath)).toEqual(expected);
      expect(await readFile(applied.backupPath!)).toEqual(source);
      expect((await stat(applied.backupPath!)).mode & 0o077).toBe(0);
      expect((await stat(join(applied.backupPath!, "..", "transaction.json"))).mode & 0o077).toBe(0);
      const receipt = JSON.parse(await readFile(join(applied.backupPath!, "..", "transaction.json"), "utf8"));
      expect(receipt.manualMarkedPersonaSha256).toBe(preview.selectedSha256);
      expect(await retireManualClaudePersona(confirm)).toMatchObject({ applied: false, changed: false });
      expect(await readdir(join(f.runtimeHome, "backups", "profile-migrations"))).toHaveLength(1);
      const transactionPath = join(applied.backupPath!, "..", "transaction.json");
      const interrupted = await readFile(transactionPath, "utf8");
      await Bun.write(transactionPath, JSON.stringify({ ...JSON.parse(interrupted), status: "rolling-back" }, null, 2) + "\n");
      await Bun.write(f.sourcePath, source);
      const rollingBack = await readFile(transactionPath, "utf8");
      await rollbackProfileMigration({ transactionId: applied.transactionId!, runtimeHome: f.runtimeHome,
        homeDir: f.homeDir, apply: false });
      expect(await readFile(transactionPath, "utf8")).toBe(rollingBack);
      await rollbackProfileMigration({ transactionId: applied.transactionId!, runtimeHome: f.runtimeHome,
        homeDir: f.homeDir, apply: true });
      expect(JSON.parse(await readFile(transactionPath, "utf8")).status).toBe("rolled-back");
      expect(await readFile(f.sourcePath)).toEqual(source);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("rejects malformed, duplicate, nested, missing marker and foreign source drift", async () => {
    const f = await fixture();
    try {
      const input = { homeDir: f.homeDir, runtimeHome: f.runtimeHome, selectedRegion: "gentle-ai:persona" } as const;
      for (const bad of ["No marker\n", "<!-- gentle-ai:persona -->\nUnclosed\n", `${marker}\n${marker}\n`,
        "<!-- gentle-ai:persona -->\n<!-- gentle-ai:rules -->\nRule.\n<!-- /gentle-ai:rules -->\n<!-- /gentle-ai:persona -->\n"]) {
        await Bun.write(f.sourcePath, bad);
        await expect(retireManualClaudePersona({ ...input, apply: false })).rejects.toThrow();
        expect(await readFile(f.sourcePath, "utf8")).toBe(bad);
      }
      await Bun.write(f.sourcePath, f.source);
      await expect(retireManualClaudePersona({ ...input, selectedRegion: "gentle-ai:rules", apply: false }))
        .rejects.toThrow("--select gentle-ai:persona");
      const preview = await retireManualClaudePersona({ ...input, apply: false });
      await Bun.write(f.sourcePath, Buffer.from(f.source.toString().replace("Old external persona.", "Changed external persona.")));
      await expect(retireManualClaudePersona({ ...input, apply: true,
        expectedSourceSha: preview.sourceSha256, expectedPreviewSha: preview.previewSha256,
        expectedSelectedSha: preview.selectedSha256 })).rejects.toThrow("source SHA-256");
      await expect(readdir(join(f.runtimeHome, "backups", "profile-migrations"))).rejects.toThrow();
      await rm(f.sourcePath);
      await Bun.write(f.sourcePath, f.source);
      await expect(retireManualClaudePersona({ ...input, apply: true,
        expectedSourceSha: preview.sourceSha256, expectedPreviewSha: preview.previewSha256,
        expectedSelectedSha: preview.selectedSha256 })).rejects.toThrow("selected persona SHA-256");
      expect(await readFile(f.sourcePath)).toEqual(f.source);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("refuses ambiguous CLI flags instead of silently choosing the first selection", async () => {
    const f = await fixture();
    try {
      for (const flags of [
        ["--select", "gentle-ai:persona", "--select", "gentle-ai:rules"],
        ["--select", "gentle-ai:persona", "--retire-orphaned-region", "gentle-ai:persona"],
      ]) {
        const result = runCoach(f.homeDir, f.runtimeHome, "retire-persona", ...flags);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain("retire-persona");
      }
      expect(await readFile(f.sourcePath)).toEqual(f.source);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("applies the draft-free CLI command only with its displayed hashes", async () => {
    const f = await fixture();
    try {
      const preview = runCoach(f.homeDir, f.runtimeHome, "retire-persona", "--select", "gentle-ai:persona");
      expect(preview.exitCode).toBe(0);
      const output = preview.stdout.toString();
      const command = output.match(/Apply after review: (.+)/)?.[1];
      expect(command).toBeTruthy();
      const flags = command!.split(" ").slice(2);
      const applied = runCoach(f.homeDir, f.runtimeHome, ...flags);
      expect([applied.exitCode, applied.stderr.toString()]).toEqual([0, ""]);
      expect(applied.stdout.toString()).toContain("Backup:");
      expect((await readFile(f.sourcePath, "utf8"))).not.toContain(marker);
      expect(await readdir(join(f.runtimeHome, "backups", "profile-migrations"))).toHaveLength(1);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("rejects final symlink and escaping parent alias", async () => {
    const f = await fixture();
    try {
      await rm(f.sourcePath);
      await symlink(join(f.root, "elsewhere.md"), f.sourcePath);
      await expect(retireManualClaudePersona({ homeDir: f.homeDir, runtimeHome: f.runtimeHome,
        selectedRegion: "gentle-ai:persona", apply: false })).rejects.toThrow();
      await rm(f.sourcePath);
      await rm(join(f.homeDir, ".claude"), { recursive: true });
      const outside = join(f.root, "outside");
      await mkdir(outside);
      await Bun.write(join(outside, "CLAUDE.md"), marker);
      await symlink(outside, join(f.homeDir, ".claude"), "dir");
      await expect(retireManualClaudePersona({ homeDir: f.homeDir, runtimeHome: f.runtimeHome,
        selectedRegion: "gentle-ai:persona", apply: false })).rejects.toThrow();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("binds apply and rollback to the canonical Claude file behind a safe parent alias", async () => {
    const f = await fixture();
    try {
      const a = join(f.homeDir, "claude-a");
      const b = join(f.homeDir, "claude-b");
      await mkdir(a);
      await mkdir(b);
      await Bun.write(join(a, "CLAUDE.md"), f.source);
      await Bun.write(join(b, "CLAUDE.md"), f.source);
      await rm(join(f.homeDir, ".claude"), { recursive: true });
      await symlink("claude-a", join(f.homeDir, ".claude"), "dir");
      const input = { homeDir: f.homeDir, runtimeHome: f.runtimeHome, selectedRegion: "gentle-ai:persona" } as const;
      const first = await retireManualClaudePersona({ ...input, apply: false });
      await rm(join(f.homeDir, ".claude"));
      await symlink("claude-b", join(f.homeDir, ".claude"), "dir");
      await expect(retireManualClaudePersona({ ...input, apply: true,
        expectedSourceSha: first.sourceSha256, expectedPreviewSha: first.previewSha256,
        expectedSelectedSha: first.selectedSha256 })).rejects.toThrow();
      await rm(join(f.homeDir, ".claude"));
      await symlink("claude-a", join(f.homeDir, ".claude"), "dir");
      const applied = await retireManualClaudePersona({ ...input, apply: true,
        expectedSourceSha: first.sourceSha256, expectedPreviewSha: first.previewSha256,
        expectedSelectedSha: first.selectedSha256 });
      await Bun.write(join(b, "CLAUDE.md"), await readFile(join(a, "CLAUDE.md")));
      await rm(join(f.homeDir, ".claude"));
      await symlink("claude-b", join(f.homeDir, ".claude"), "dir");
      await expect(rollbackProfileMigration({ transactionId: applied.transactionId!,
        runtimeHome: f.runtimeHome, homeDir: f.homeDir, apply: true })).rejects.toThrow("canonical");
      expect(await readFile(join(b, "CLAUDE.md"))).toEqual(await readFile(join(a, "CLAUDE.md")));
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
});
