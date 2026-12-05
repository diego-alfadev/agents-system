import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, lstat, realpath, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createTargetDefinition, previewTargetAdoption, applyTargetAdoption, rollbackTargetAdoption, readTargetRegistration } from "../src/application/target-registration";

const source = "# Preserve this comment.\nagent: codex\nprofile: jarvis\ndestination: '${HOME}/.codex/AGENTS.md'\nmode: managed-block\nenabled: true\n";
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith adoption ;$' -"));
  const home = join(root, "runtime");
  await mkdir(join(home, "targets"), { recursive: true });
  await Bun.write(join(home, "targets", "codex.yaml"), source);
  return { root, home, path: join(home, "targets", "codex.yaml") };
}
function cli(home: string, ...args: string[]) {
  return Bun.spawnSync({ cmd: [process.execPath, "run", join(import.meta.dir, "..", "bin", "distribute.ts"), "target", ...args],
    env: { ...process.env, HOME: join(home, "fixture-user"), GENTLESMITH_HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, "..", "bun-cache"), PATH: "" }, stdout: "pipe", stderr: "pipe" });
}

describe("resource-scoped target creation and adoption", () => {
  test("adoption confirmation cannot authorize another target command", async () => {
    const f = await fixture();
    try {
      for (const command of ["list", "add", "enable", "disable", "remove", "purge", "set-profile"]) {
        const result = cli(f.home, command, "codex", "jarvis", "--confirm-preview-hash", "0".repeat(64));
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain("Adoption confirmation is only supported");
        expect(await readFile(f.path, "utf8")).toBe(source);
        expect(await readdir(f.home)).toEqual(["targets"]);
      }
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("presence and arbitrary home are not authority; creation is exclusive and registered", async () => {
    const f = await fixture();
    try {
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      await expect(createTargetDefinition(f.home, "codex", Buffer.from("replacement"))).rejects.toThrow();
      expect(await readFile(f.path, "utf8")).toBe(source);
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      await createTargetDefinition(f.home, "claude", Buffer.from(source.replace("codex", "claude")));
      const proof = await readTargetRegistration(f.home, "claude");
      expect(proof).toMatchObject({ kind: "creation", scope: "profile-scalar-only", target: "claude" });
      expect(proof!.resource.canonicalPath).toBe(join(await realpath(f.home), "targets", "claude.yaml"));
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("exact preview, confirmation, record-only apply, backup, rollback and idempotence", async () => {
    const f = await fixture();
    try {
      const before = await lstat(f.path);
      const preview = await previewTargetAdoption(f.home, "codex");
      expect(preview.sourceBase64).toBe(Buffer.from(source).toString("base64"));
      expect(preview.resource.sha256).toBe(sha(source));
      expect(preview.scope).toBe("profile-scalar-only");
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      expect(await previewTargetAdoption(f.home, "codex")).toEqual(preview);
      await expect(applyTargetAdoption(f.home, "codex", "")).rejects.toThrow("confirmation");
      const applied = await applyTargetAdoption(f.home, "codex", preview.previewHash);
      expect(applied.changed).toBe(true);
      expect(await readFile(applied.backupPath, "utf8")).toBe("null\n");
      expect(await readFile(f.path, "utf8")).toBe(source);
      expect((await lstat(f.path)).ino).toBe(before.ino);
      expect(await readTargetRegistration(f.home, "codex")).toMatchObject({ kind: "adoption", scope: "profile-scalar-only" });
      expect((await applyTargetAdoption(f.home, "codex", preview.previewHash)).changed).toBe(false);
      expect((await rollbackTargetAdoption(f.home, "codex", preview.previewHash, false)).changed).toBe(false);
      expect(await readTargetRegistration(f.home, "codex")).not.toBeNull();
      expect((await rollbackTargetAdoption(f.home, "codex", preview.previewHash, true)).changed).toBe(true);
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      expect((await rollbackTargetAdoption(f.home, "codex", preview.previewHash, true)).changed).toBe(false);
      await expect(applyTargetAdoption(f.home, "codex", preview.previewHash)).rejects.toThrow("rolled back");
      expect(await readFile(f.path, "utf8")).toBe(source);
      const revised = await previewTargetAdoption(f.home, "codex");
      expect(revised.previewHash).not.toBe(preview.previewHash);
      expect((await applyTargetAdoption(f.home, "codex", revised.previewHash)).changed).toBe(true);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("source drift and same-byte inode replacement invalidate confirmed preview and proof", async () => {
    const f = await fixture();
    try {
      const preview = await previewTargetAdoption(f.home, "codex");
      await Bun.write(f.path, source + "# drift\n");
      await expect(applyTargetAdoption(f.home, "codex", preview.previewHash)).rejects.toThrow("drift");
      await Bun.write(f.path, source);
      const fresh = await previewTargetAdoption(f.home, "codex");
      await rename(f.path, f.path + ".old");
      await Bun.write(f.path, source);
      await expect(applyTargetAdoption(f.home, "codex", fresh.previewHash)).rejects.toThrow("drift");
      const latest = await previewTargetAdoption(f.home, "codex");
      await applyTargetAdoption(f.home, "codex", latest.previewHash);
      await Bun.write(f.path, source + "# mutation\n");
      await expect(readTargetRegistration(f.home, "codex")).rejects.toThrow("drift");
      await expect(rollbackTargetAdoption(f.home, "codex", latest.previewHash, true)).rejects.toThrow("drift");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("target alias escape and retarget, root retarget and cross-target replay fail closed", async () => {
    const f = await fixture();
    try {
      await Bun.write(join(f.home, "targets", "claude.yaml"), source);
      const preview = await previewTargetAdoption(f.home, "codex");
      await expect(applyTargetAdoption(f.home, "claude", preview.previewHash)).rejects.toThrow();
      await rename(f.path, f.path + ".old");
      await symlink(f.path + ".old", f.path);
      await expect(previewTargetAdoption(f.home, "codex")).rejects.toThrow();
      await rm(f.path);
      await rename(f.path + ".old", f.path);
      const alias = join(f.root, "alias");
      await symlink(f.home, alias, "dir");
      const a = await previewTargetAdoption(alias, "codex");
      const other = join(f.root, "other");
      await mkdir(join(other, "targets"), { recursive: true });
      await Bun.write(join(other, "targets", "codex.yaml"), source);
      await rm(alias);
      await symlink(other, alias, "dir");
      await expect(applyTargetAdoption(alias, "codex", a.previewHash)).rejects.toThrow();
      const outside = join(f.root, "outside");
      await mkdir(outside);
      await Bun.write(join(outside, "codex.yaml"), source);
      await rm(join(f.home, "targets"), { recursive: true });
      await symlink(outside, join(f.home, "targets"), "dir");
      await expect(previewTargetAdoption(f.home, "codex")).rejects.toThrow("escape");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("safe target directory alias is bound for apply and rollback", async () => {
    const f = await fixture();
    try {
      await rename(join(f.home, "targets"), join(f.home, "targets-a"));
      await mkdir(join(f.home, "targets-b"));
      await Bun.write(join(f.home, "targets-b", "codex.yaml"), source);
      await symlink("targets-a", join(f.home, "targets"), "dir");
      const p = await previewTargetAdoption(f.home, "codex");
      await applyTargetAdoption(f.home, "codex", p.previewHash);
      await rm(join(f.home, "targets"));
      await symlink("targets-b", join(f.home, "targets"), "dir");
      await expect(readTargetRegistration(f.home, "codex")).rejects.toThrow("drift");
      await expect(rollbackTargetAdoption(f.home, "codex", p.previewHash, true)).rejects.toThrow("drift");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("tampered preview, registration, backup and receipt never grant authority", async () => {
    const f = await fixture();
    try {
      const p = await previewTargetAdoption(f.home, "codex");
      const previewBytes = await readFile(p.previewPath);
      await Bun.write(p.previewPath, "{}");
      await expect(applyTargetAdoption(f.home, "codex", p.previewHash)).rejects.toThrow();
      await expect(previewTargetAdoption(f.home, "codex")).rejects.toThrow();
      await Bun.write(p.previewPath, previewBytes);
      const applied = await applyTargetAdoption(f.home, "codex", p.previewHash);
      const proof = (await readTargetRegistration(f.home, "codex"))!;
      const recordBytes = await readFile(proof.recordPath);
      await Bun.write(proof.recordPath, "{}");
      await expect(readTargetRegistration(f.home, "codex")).rejects.toThrow();
      await expect(rollbackTargetAdoption(f.home, "codex", p.previewHash, true)).rejects.toThrow();
      await Bun.write(proof.recordPath, recordBytes);
      const receiptBytes = await readFile(applied.receiptPath);
      await Bun.write(applied.receiptPath, "{}");
      await expect(readTargetRegistration(f.home, "codex")).rejects.toThrow();
      await expect(applyTargetAdoption(f.home, "codex", p.previewHash)).rejects.toThrow();
      await Bun.write(applied.receiptPath, receiptBytes);
      await Bun.write(applied.backupPath, "tampered");
      await expect(rollbackTargetAdoption(f.home, "codex", p.previewHash, true)).rejects.toThrow();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("resumes a prepared apply and an interrupted rollback without editing YAML", async () => {
    const f = await fixture();
    try {
      const p = await previewTargetAdoption(f.home, "codex");
      await applyTargetAdoption(f.home, "codex", p.previewHash);
      const proof = (await readTargetRegistration(f.home, "codex"))!;
      const record = await readFile(proof.recordPath);
      // Simulate interruption after durable backup/receipt but before record write.
      await rm(proof.recordPath);
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      expect((await applyTargetAdoption(f.home, "codex", p.previewHash)).changed).toBe(true);
      await rollbackTargetAdoption(f.home, "codex", p.previewHash, true);
      // Simulate interruption after revocation marker but before prior record restoration.
      await Bun.write(proof.recordPath, record);
      await expect(readTargetRegistration(f.home, "codex")).rejects.toThrow("revoked");
      expect((await rollbackTargetAdoption(f.home, "codex", p.previewHash, true)).changed).toBe(true);
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      expect(await readFile(f.path, "utf8")).toBe(source);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("creation is scoped, refuses malformed targets, and stale re-adoption backs up the prior record", async () => {
    const f = await fixture();
    try {
      for (const bytes of [Buffer.from([0xff]), Buffer.from("agent: codex\nprofile: [jarvis]\n"),
        Buffer.from(source + "profile: duplicate\n")]) {
        await expect(createTargetDefinition(f.home, "claude", bytes)).rejects.toThrow();
      }
      await expect(previewTargetAdoption(f.home, "../codex")).rejects.toThrow();
      await createTargetDefinition(f.home, "claude", Buffer.from(source));
      const old = (await readTargetRegistration(f.home, "claude"))!;
      const oldBytes = await readFile(old.recordPath);
      await Bun.write(join(f.home, "targets", "claude.yaml"), source + "# manual update\n");
      const p = await previewTargetAdoption(f.home, "claude");
      const applied = await applyTargetAdoption(f.home, "claude", p.previewHash);
      expect(JSON.parse(await readFile(applied.backupPath, "utf8"))).toBe(oldBytes.toString("base64"));
      await rollbackTargetAdoption(f.home, "claude", p.previewHash, true);
      expect(await readFile(old.recordPath)).toEqual(oldBytes);
      await expect(readTargetRegistration(f.home, "claude")).rejects.toThrow("drift");
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      const record = JSON.parse(oldBytes.toString());
      record.payload.scope = "root";
      record.sha256 = sha(JSON.stringify(record.payload));
      await Bun.write(old.recordPath, JSON.stringify(record) + "\n");
      await expect(readTargetRegistration(f.home, "claude")).rejects.toThrow("scope");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("a held authority lock and symlinked bookkeeping cannot authorize or overwrite", async () => {
    const f = await fixture();
    try {
      const p = await previewTargetAdoption(f.home, "codex");
      const base = join(f.home, ".target-authority");
      await Bun.write(join(base, ".lock"), "999999999\n");
      await expect(applyTargetAdoption(f.home, "codex", p.previewHash)).rejects.toThrow("locked");
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      await rm(join(base, ".lock"));
      await rename(join(base, "records"), join(f.root, "records"));
      await symlink(join(f.root, "records"), join(base, "records"), "dir");
      await expect(applyTargetAdoption(f.home, "codex", p.previewHash)).rejects.toThrow("directory");
      await expect(readTargetRegistration(f.home, "codex")).rejects.toThrow("directory");
      expect(await readFile(f.path, "utf8")).toBe(source);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("rollback history belongs to exactly one name, not a name prefix", async () => {
    const f = await fixture();
    try {
      await Bun.write(join(f.home, "targets", "codex-alt.yaml"), source);
      const codex = await previewTargetAdoption(f.home, "codex");
      const other = await previewTargetAdoption(f.home, "codex-alt");
      await applyTargetAdoption(f.home, "codex-alt", other.previewHash);
      await rollbackTargetAdoption(f.home, "codex-alt", other.previewHash, true);
      expect(await previewTargetAdoption(f.home, "codex")).toEqual(codex);
      await applyTargetAdoption(f.home, "codex", codex.previewHash);
      expect(await readTargetRegistration(f.home, "codex-alt")).toBeNull();
      expect(await readTargetRegistration(f.home, "codex")).not.toBeNull();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("CLI add and init preserve existing YAML and do not silently register it", async () => {
    const f = await fixture();
    try {
      expect(cli(f.home, "add", "codex").exitCode).toBe(0);
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      expect(await readFile(f.path, "utf8")).toBe(source);
      const init = Bun.spawnSync({ cmd: [process.execPath, "run", join(import.meta.dir, "..", "bin", "distribute.ts"), "init"],
        env: { ...process.env, HOME: join(f.root, "user"), GENTLESMITH_HOME: f.home, PATH: "" }, stdout: "pipe", stderr: "pipe" });
      expect([init.exitCode, init.stderr.toString()]).toEqual([0, ""]);
      expect(await readFile(f.path, "utf8")).toBe(source);
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      expect(cli(f.home, "add", "claude").exitCode).toBe(0);
      expect(await readTargetRegistration(f.home, "claude")).toMatchObject({ kind: "creation" });
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("init registers new definitions and repeated bootstrap preserves their identity", async () => {
    const f = await fixture();
    try {
      await rm(f.path);
      const run = () => Bun.spawnSync({ cmd: [process.execPath, "run", join(import.meta.dir, "..", "bin", "distribute.ts"), "init"],
        env: { ...process.env, HOME: join(f.root, "empty-user"), GENTLESMITH_HOME: f.home, PATH: "" }, stdout: "pipe", stderr: "pipe" });
      const first = run();
      expect([first.exitCode, first.stderr.toString()]).toEqual([0, ""]);
      const proof = await readTargetRegistration(f.home, "codex");
      expect(proof).toMatchObject({ kind: "creation" });
      const bytes = await readFile(f.path);
      expect(run().exitCode).toBe(0);
      expect(await readTargetRegistration(f.home, "codex")).toEqual(proof);
      expect(await readFile(f.path)).toEqual(bytes);
      await rename(f.path, f.path + ".old");
      await Bun.write(f.path, bytes);
      await expect(readTargetRegistration(f.home, "codex")).rejects.toThrow("drift");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("exact record substitution after preview is refused even if its hash seal is valid", async () => {
    const f = await fixture();
    try {
      const p = await previewTargetAdoption(f.home, "codex");
      await createTargetDefinition(f.home, "claude", Buffer.from(source));
      const other = (await readTargetRegistration(f.home, "claude"))!;
      const recordPath = join(f.home, ".target-authority", "records", "codex.json");
      await Bun.write(recordPath, await readFile(other.recordPath));
      await expect(readTargetRegistration(f.home, "codex")).rejects.toThrow("binding");
      await expect(applyTargetAdoption(f.home, "codex", p.previewHash)).rejects.toThrow();
      expect(await readFile(f.path, "utf8")).toBe(source);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("explicit re-creation after remove replaces only stale same-resource registration with a backup", async () => {
    const f = await fixture();
    try {
      expect(cli(f.home, "add", "claude").exitCode).toBe(0);
      const first = (await readTargetRegistration(f.home, "claude"))!;
      const firstRecord = await readFile(first.recordPath);
      expect(cli(f.home, "remove", "claude").exitCode).toBe(0);
      const second = cli(f.home, "add", "claude");
      expect([second.exitCode, second.stderr.toString()]).toEqual([0, ""]);
      const proof = (await readTargetRegistration(f.home, "claude"))!;
      expect(proof.kind).toBe("creation");
      expect(proof.recordHash).not.toBe(first.recordHash);
      const backups = await readdir(join(f.home, ".target-authority", "backups"));
      expect(backups).toContain(`claude-creation-${proof.recordHash}.json`);
      expect(await readFile(join(f.home, ".target-authority", "backups", `claude-creation-${proof.recordHash}.json`))).toEqual(firstRecord);
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("CLI preview/apply/rollback is shell-safe, hash-bound and rejects ambiguous flags", async () => {
    const f = await fixture();
    try {
      const result = cli(f.home, "adopt", "codex");
      expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
      const output = result.stdout.toString();
      expect(output).toContain("Exact target definition bytes");
      expect(output).toContain("profile scalar only");
      expect(output).toContain("does not edit agent instruction files");
      const command = output.match(/Apply after review: (.+)/)?.[1];
      expect(command).toContain("GENTLESMITH_HOME='");
      const shim = join(f.root, "shim");
      await mkdir(shim);
      await Bun.write(join(shim, "gentlesmith"), `#!/bin/sh\nexec '${process.execPath}' run '${join(import.meta.dir, "..", "bin", "distribute.ts")}' "$@"\n`);
      await chmod(join(shim, "gentlesmith"), 0o755);
      const replay = Bun.spawnSync({ cmd: ["/bin/sh", "-c", command!], env: { ...process.env, PATH: shim }, stdout: "pipe", stderr: "pipe" });
      expect([replay.exitCode, replay.stderr.toString()]).toEqual([0, ""]);
      expect(replay.stdout.toString()).toContain("Backup:");
      const p = await previewTargetAdoption(f.home, "codex");
      expect(cli(f.home, "adopt", "codex", "--apply").exitCode).not.toBe(0);
      expect(cli(f.home, "adopt", "codex", "--confirm-preview-hash", p.previewHash, "--confirm-preview-hash", p.previewHash, "--apply").exitCode).not.toBe(0);
      const appliedHash = output.match(/Preview SHA-256: ([a-f0-9]{64})/)![1];
      expect(cli(f.home, "adopt-rollback", "codex", "--confirm-preview-hash", appliedHash).exitCode).toBe(0);
      expect(await readTargetRegistration(f.home, "codex")).not.toBeNull();
      expect(cli(f.home, "adopt-rollback", "codex", "--confirm-preview-hash", appliedHash, "--apply").exitCode).toBe(0);
      expect(await readTargetRegistration(f.home, "codex")).toBeNull();
      expect(await readFile(f.path, "utf8")).toBe(source);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
});
