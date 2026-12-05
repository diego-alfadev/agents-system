import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { readTargetRegistration } from "../src/application/target-registration";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYAML } from "yaml";

import { createTargetDefinition, previewTargetAdoption, applyTargetAdoption } from "../src/application/target-registration";

async function adopt(runtime: string) {
  const preview = await previewTargetAdoption(runtime, "codex");
  await applyTargetAdoption(runtime, "codex", preview.previewHash);
}

const repo = join(import.meta.dir, "..");
const profile = join(import.meta.dir, "fixtures", "profile-v1", "basic", "gentlesmith.profile.yaml");

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith-v1-preview-"));
  const home = join(root, "home");
  const runtime = join(root, "runtime");
  const destination = join(root, "AGENTS.md");
  const target = join(runtime, "targets", "codex.yaml");
  await mkdir(home, { recursive: true });
  await mkdir(join(runtime, "targets"), { recursive: true });
  await Bun.write(destination, "Human instructions.\n");
  await createTargetDefinition(runtime, "codex", Buffer.from([
    "agent: codex",
    "profile: existing-profile",
    `destination: ${JSON.stringify(destination)}`,
    "mode: managed-block",
    "enabled: true",
    "",
  ].join("\n")));
  return { root, home, runtime, destination, target };
}

function preview(home: string, runtime: string, target = "codex") {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "preview", "--profile", profile, "--target", target, "--json"],
    cwd: repo,
    env: { ...process.env, HOME: home, GENTLESMITH_HOME: runtime },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function apply(home: string, runtime: string, hash: string, extra: string[] = []) {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "apply", "--profile", profile, "--target", "codex", "--preview-hash", hash, "--apply", "--json", ...extra],
    cwd: repo,
    env: { ...process.env, HOME: home, GENTLESMITH_HOME: runtime },
    stdout: "pipe", stderr: "pipe",
  });
}

async function waitFor(path: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function asyncApply(home: string, runtime: string, hash: string, extraEnv: Record<string, string>) {
  return Bun.spawn({
    cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "apply", "--profile", profile, "--target", "codex", "--preview-hash", hash, "--apply"],
    cwd: repo, env: { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, ...extraEnv },
    stdout: "pipe", stderr: "pipe",
  });
}

describe("Profile v1 preview-linked apply", () => {
  test("emits a directly copyable shell-safe action for a hostile manifest path", async () => {
    const state = await fixture();
    try {
      const manifestDir = join(state.root, "profile's $(touch PWNED_RC5) ; draft");
      await cp(join(import.meta.dir, "fixtures", "profile-v1", "basic"), manifestDir, { recursive: true });
      const manifest = join(manifestDir, "gentlesmith.profile.yaml");
      const previewResult = Bun.spawnSync({
        cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "preview", "--profile", manifest, "--target", "codex", "--json"],
        cwd: state.root,
        env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime },
        stdout: "pipe", stderr: "pipe",
      });
      expect(previewResult.exitCode).toBe(0);
      const report = JSON.parse(previewResult.stdout.toString());
      expect(report.conflicts).toEqual([]);
      expect(report.previewHash).toMatch(/^[a-f0-9]{64}$/);

      const bin = join(state.root, "bin");
      const argvLog = join(state.root, "argv.log");
      await mkdir(bin);
      const shim = join(bin, "gentlesmith");
      await Bun.write(shim, '#!/bin/sh\nprintf "%s\\n" "$@" > "$GENTLESMITH_RC5_ARGV_LOG"\nexec "$BUN_BIN" run "$GENTLESMITH_CLI" "$@"\n');
      await chmod(shim, 0o755);
      const applied = Bun.spawnSync({
        cmd: ["/bin/sh", "-c", report.nextAction],
        cwd: state.root,
        env: {
          ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          BUN_BIN: process.execPath, GENTLESMITH_CLI: join(repo, "bin", "distribute.ts"),
          GENTLESMITH_RC5_ARGV_LOG: argvLog,
        },
        stdout: "pipe", stderr: "pipe",
      });
      expect(applied.exitCode).toBe(0);
      expect(await readFile(argvLog, "utf8")).toBe([
        "v1", "apply", "--profile", manifest, "--target", "codex",
        "--preview-hash", report.previewHash, "--apply", "",
      ].join("\n"));
      expect(existsSync(join(state.root, "PWNED_RC5"))).toBe(false);
      expect(parseYAML(await readFile(state.target, "utf8")).profile).toBe(manifest);
      expect(await readFile(state.destination, "utf8")).toContain("gentle-ai-overlay:gentlesmith");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("requires an explicit action and exact preview hash, then is repeatable after fresh preview", async () => {
    const state = await fixture();
    try {
      await Bun.write(state.target, `# Keep this operator note.\n${await readFile(state.target, "utf8")}`);
      await adopt(state.runtime);
      const first = JSON.parse(preview(state.home, state.runtime).stdout.toString());
      expect(first.previewHash).toMatch(/^[a-f0-9]{64}$/);
      expect(first.conflicts).toEqual([]);
      const missingAction = Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "apply", "--profile", profile, "--target", "codex", "--preview-hash", first.previewHash], cwd: repo, env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime }, stdout: "pipe", stderr: "pipe" });
      expect(missingAction.exitCode).not.toBe(0);
      expect(apply(state.home, state.runtime, "0".repeat(64)).exitCode).not.toBe(0);
      expect(await readFile(state.target, "utf8")).toContain("profile: existing-profile");
      const success = apply(state.home, state.runtime, first.previewHash);
      expect(success.exitCode).toBe(0);
      expect(await readFile(state.target, "utf8")).toContain(profile);
      expect(await readFile(state.target, "utf8")).toContain("# Keep this operator note.");
      expect(await readFile(state.destination, "utf8")).toContain("gentle-ai-overlay:gentlesmith");
      expect(apply(state.home, state.runtime, first.previewHash).exitCode).toBe(0);
      const second = JSON.parse(preview(state.home, state.runtime).stdout.toString());
      const repeat = apply(state.home, state.runtime, second.previewHash);
      expect(repeat.exitCode).toBe(0);
      expect(JSON.parse(repeat.stdout.toString()).status).toBe("unchanged");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test.each(["manifest", "artifact", "target", "destination"])("rejects %s drift", async (kind) => {
    const state = await fixture();
    const localArtifacts = join(state.root, "artifacts");
    try {
      await import("node:fs/promises").then(({ cp }) => cp(join(import.meta.dir, "fixtures", "profile-v1", "basic"), state.root, { recursive: true }));
      const before = JSON.parse(Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "preview", "--profile", join(state.root, "gentlesmith.profile.yaml"), "--target", "codex", "--json"], cwd: repo, env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime }, stdout: "pipe", stderr: "pipe" }).stdout.toString());
      if (kind === "manifest") await Bun.write(join(state.root, "gentlesmith.profile.yaml"), `${await readFile(join(state.root, "gentlesmith.profile.yaml"), "utf8")}\n# drift\n`);
      if (kind === "artifact") await Bun.write(join(localArtifacts, "rules", "safety.md"), `${await readFile(join(localArtifacts, "rules", "safety.md"), "utf8")}\nDrift.\n`);
      if (kind === "target") await Bun.write(state.target, `${await readFile(state.target, "utf8")}\n# drift\n`);
      if (kind === "destination") await Bun.write(state.destination, "Human instructions changed.\n");
      const result = Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "apply", "--profile", join(state.root, "gentlesmith.profile.yaml"), "--target", "codex", "--preview-hash", before.previewHash, "--apply"], cwd: repo, env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime }, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(kind === "target" ? "target adopt" : "preview hash mismatch");
      expect(await readFile(state.target, "utf8")).toContain("profile: existing-profile");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("rolls back both resources after injected second-step failure", async () => {
    const state = await fixture();
    try {
      const before = JSON.parse(preview(state.home, state.runtime).stdout.toString());
      const target = await readFile(state.target);
      const destination = await readFile(state.destination);
      const result = Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "apply", "--profile", profile, "--target", "codex", "--preview-hash", before.previewHash, "--apply"], cwd: repo, env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime, GENTLESMITH_V1_FAIL_AFTER_TARGET_WRITE: "1" }, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).not.toBe(0);
      expect(await readFile(state.target)).toEqual(target);
      expect(await readFile(state.destination)).toEqual(destination);
      expect(apply(state.home, state.runtime, before.previewHash).exitCode).not.toBe(0);
      const fresh = JSON.parse(preview(state.home, state.runtime).stdout.toString());
      expect(apply(state.home, state.runtime, fresh.previewHash).exitCode).toBe(0);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("creates an absent destination only after the hash-bound apply", async () => {
    const state = await fixture();
    try {
      await rm(state.destination);
      const report = JSON.parse(preview(state.home, state.runtime).stdout.toString());
      expect(report.previewHash).toMatch(/^[a-f0-9]{64}$/);
      expect(existsSync(state.destination)).toBe(false);
      expect(apply(state.home, state.runtime, report.previewHash).exitCode).toBe(0);
      expect(await readFile(state.destination, "utf8")).toContain("gentle-ai-overlay:gentlesmith");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("rechecks enabled-target collisions at apply, not just preview", async () => {
    const state = await fixture();
    try {
      const report = JSON.parse(preview(state.home, state.runtime).stdout.toString());
      const targetBefore = await readFile(state.target);
      const destinationBefore = await readFile(state.destination);
      await Bun.write(join(state.runtime, "targets", "other.yaml"), ["agent: codex", "profile: existing-profile", `destination: ${JSON.stringify(state.destination)}`, "mode: managed-block", "enabled: true", ""].join("\n"));
      const result = apply(state.home, state.runtime, report.previewHash);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("also used by enabled target");
      expect(await readFile(state.target)).toEqual(targetBefore);
      expect(await readFile(state.destination)).toEqual(destinationBefore);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("runs imported draft through inspect, status, preview, and explicit apply", async () => {
    const state = await fixture();
    try {
      const source = join(state.root, "source", "AGENTS.md");
      const draft = join(state.root, "draft");
      await mkdir(join(state.root, "source"), { recursive: true });
      await Bun.write(source, "# AGENTS.md\n\n## Rules\n\nVerify before editing.\n");
      const run = (args: string[]) => Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), ...args], cwd: repo, env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime }, stdout: "pipe", stderr: "pipe" });
      expect(run(["import", "example", "--source", source, "--out", draft, "--target", "codex"]).exitCode).toBe(0);
      const manifest = join(draft, "gentlesmith.profile.yaml");
      expect(run(["v1", "inspect", "--profile", manifest, "--json"]).exitCode).toBe(0);
      expect(run(["status"]).exitCode).toBe(0);
      const before = await readFile(state.target);
      const previewResult = run(["v1", "preview", "--profile", manifest, "--target", "codex", "--json"]);
      expect(previewResult.exitCode).toBe(0);
      const report = JSON.parse(previewResult.stdout.toString());
      expect(await readFile(state.target)).toEqual(before);
      const applied = run(["v1", "apply", "--profile", manifest, "--target", "codex", "--preview-hash", report.previewHash, "--apply", "--json"]);
      expect(applied.exitCode).toBe(0);
      expect(JSON.parse(applied.stdout.toString()).status).toBe("applied");
      expect(await readFile(state.target, "utf8")).toContain(manifest);
      expect(await readFile(state.destination, "utf8")).toContain("Verify before editing.");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("rejects a target edit made after durable backups but before replacement", async () => {
    const state = await fixture();
    try {
      const hash = JSON.parse(preview(state.home, state.runtime).stdout.toString()).previewHash;
      const child = asyncApply(state.home, state.runtime, hash, { GENTLESMITH_V1_TEST_PAUSE_AFTER_BACKUP_MS: "500" });
      await waitFor(join(state.runtime, "transactions", "profile-v1", "codex", "journal.json"));
      await Bun.write(state.target, `${await readFile(state.target, "utf8")}\n# concurrent edit\n`);
      expect(await child.exited).not.toBe(0);
      expect(await readFile(state.target, "utf8")).toContain("# concurrent edit");
      expect(await readFile(state.destination, "utf8")).toBe("Human instructions.\n");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("recovers a crash after target replacement with verified journal and backups", async () => {
    const state = await fixture();
    try {
      const before = await readFile(state.target);
      const destination = await readFile(state.destination);
      const hash = JSON.parse(preview(state.home, state.runtime).stdout.toString()).previewHash;
      const child = asyncApply(state.home, state.runtime, hash, { GENTLESMITH_V1_TEST_EXIT_AFTER_TARGET_WRITE: "1" });
      expect(await child.exited).not.toBe(0);
      expect(await readFile(state.target)).not.toEqual(before);
      expect(await readFile(state.destination)).toEqual(destination);
      const blocked = apply(state.home, state.runtime, hash);
      expect(blocked.exitCode).not.toBe(0);
      const recover = Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "recover", "--target", "codex", "--apply", "--json"], cwd: repo, env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime }, stdout: "pipe", stderr: "pipe" });
      expect(recover.exitCode).toBe(0);
      expect(await readFile(state.target)).toEqual(before);
      expect(await readFile(state.destination)).toEqual(destination);
      expect(existsSync(join(state.runtime, "transactions", "profile-v1", "codex"))).toBe(false);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("refuses recovery when a backup is tampered", async () => {
    const state = await fixture();
    try {
      const hash = JSON.parse(preview(state.home, state.runtime).stdout.toString()).previewHash;
      expect(await asyncApply(state.home, state.runtime, hash, { GENTLESMITH_V1_TEST_EXIT_AFTER_TARGET_WRITE: "1" }).exited).not.toBe(0);
      const tx = join(state.runtime, "transactions", "profile-v1", "codex");
      const changed = await readFile(state.target);
      await Bun.write(join(tx, "target.before"), "tampered\n");
      const recover = Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "recover", "--target", "codex", "--apply"], cwd: repo, env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime }, stdout: "pipe", stderr: "pipe" });
      expect(recover.exitCode).not.toBe(0);
      expect(await readFile(state.target)).toEqual(changed);
      expect(existsSync(tx)).toBe(true);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("refuses recovery when the journal is tampered", async () => {
    const state = await fixture();
    try {
      const hash = JSON.parse(preview(state.home, state.runtime).stdout.toString()).previewHash;
      expect(await asyncApply(state.home, state.runtime, hash, { GENTLESMITH_V1_TEST_EXIT_AFTER_TARGET_WRITE: "1" }).exited).not.toBe(0);
      const tx = join(state.runtime, "transactions", "profile-v1", "codex");
      const changed = await readFile(state.target);
      await Bun.write(join(tx, "journal.json"), `${await readFile(join(tx, "journal.json"), "utf8")} `);
      const recover = Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "recover", "--target", "codex", "--apply"], cwd: repo, env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime }, stdout: "pipe", stderr: "pipe" });
      expect(recover.exitCode).not.toBe(0);
      expect(recover.stderr.toString()).toContain("journal hash mismatch");
      expect(await readFile(state.target)).toEqual(changed);
      expect(existsSync(tx)).toBe(true);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("attempts target compensation even when destination has third-party drift", async () => {
    const state = await fixture();
    try {
      const before = await readFile(state.target);
      const hash = JSON.parse(preview(state.home, state.runtime).stdout.toString()).previewHash;
      const child = asyncApply(state.home, state.runtime, hash, { GENTLESMITH_V1_FAIL_AFTER_TARGET_WRITE: "1", GENTLESMITH_V1_TEST_PAUSE_AFTER_TARGET_WRITE_MS: "500" });
      await waitFor(join(state.runtime, "transactions", "profile-v1", "codex", "target.written"));
      await Bun.write(state.destination, "Third-party edit.\n");
      expect(await child.exited).not.toBe(0);
      expect(await readFile(state.target)).toEqual(before);
      expect(await readFile(state.destination, "utf8")).toBe("Third-party edit.\n");
      expect(existsSync(join(state.runtime, "transactions", "profile-v1", "codex", "journal.json"))).toBe(true);
      const recover = Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "v1", "recover", "--target", "codex", "--apply"], cwd: repo, env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime }, stdout: "pipe", stderr: "pipe" });
      expect(recover.exitCode).not.toBe(0);
      expect(await readFile(state.destination, "utf8")).toBe("Third-party edit.\n");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });
});

describe("Profile v1 target preview", () => {
  test("shows deterministic changes and next action without rebinding or writing files", async () => {
    const state = await fixture();
    try {
      const bindingBefore = await readFile(state.target);
      const destinationBefore = await readFile(state.destination);
      const targetMtime = (await stat(state.target)).mtimeMs;
      const destinationMtime = (await stat(state.destination)).mtimeMs;

      const first = preview(state.home, state.runtime);
      const second = preview(state.home, state.runtime);
      expect(first.exitCode).toBe(0);
      expect(second.exitCode).toBe(0);
      expect(first.stdout.toString()).toBe(second.stdout.toString());
      const report = JSON.parse(first.stdout.toString());
      expect(report).toMatchObject({
        mode: "read-only",
        profile: "jarvis-portable",
        target: { name: "codex", boundProfile: "existing-profile", destination: state.destination },
        changes: [
          { kind: "binding", from: "existing-profile", to: profile },
          { kind: "destination", path: state.destination, action: "append-block" },
        ],
        conflicts: [],
      });
      expect(report.nextAction).toContain("v1 apply");
      expect(await readFile(state.target)).toEqual(bindingBefore);
      expect(await readFile(state.destination)).toEqual(destinationBefore);
      expect((await stat(state.target)).mtimeMs).toBe(targetMtime);
      expect((await stat(state.destination)).mtimeMs).toBe(destinationMtime);
      expect(existsSync(join(state.runtime, ".last-rendered"))).toBe(false);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("refuses absent and disabled installed targets without creating preview artifacts", async () => {
    const state = await fixture();
    try {
      const absent = preview(state.home, state.runtime, "missing");
      expect(absent.exitCode).not.toBe(0);
      expect(absent.stderr.toString()).toContain("Target not installed");
      const invalid = preview(state.home, state.runtime, "../codex");
      expect(invalid.exitCode).not.toBe(0);
      expect(invalid.stderr.toString()).toContain("Invalid target name");
      await Bun.write(state.target, (await readFile(state.target, "utf8")).replace("enabled: true", "enabled: false"));
      const disabled = preview(state.home, state.runtime);
      expect(disabled.exitCode).not.toBe(0);
      expect(disabled.stderr.toString()).toContain("Target is disabled");
      expect(existsSync(join(state.runtime, ".last-rendered"))).toBe(false);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("reports malformed destination as a conflict without changing it", async () => {
    const state = await fixture();
    try {
      const malformed = "<!-- gentle-ai:broken -->\ncontent\n";
      await Bun.write(state.destination, malformed);
      const result = preview(state.home, state.runtime);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout.toString());
      expect(report.changes).toEqual([]);
      expect(report.conflicts[0]).toContain("malformed managed regions");
      expect(await readFile(state.destination, "utf8")).toBe(malformed);
      expect(existsSync(join(state.runtime, ".last-rendered"))).toBe(false);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("rejects non-UTF-8 foreign bytes instead of normalizing them", async () => {
    const state = await fixture();
    try {
      const original = Buffer.from([0xff, 0x0a, 0x41]);
      await Bun.write(state.destination, original);
      const report = JSON.parse(preview(state.home, state.runtime).stdout.toString());
      expect(report.changes).toEqual([]);
      expect(report.conflicts.join(" ")).toContain("not valid UTF-8");
      expect(await readFile(state.destination)).toEqual(original);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("reports an enabled target destination collision without writing", async () => {
    const state = await fixture();
    try {
      const secondTarget = join(state.runtime, "targets", "other.yaml");
      await Bun.write(secondTarget, [
        "agent: codex",
        "profile: existing-profile",
        `destination: ${JSON.stringify(state.destination)}`,
        "mode: managed-block",
        "enabled: true",
        "",
      ].join("\n"));
      const before = await readFile(state.destination);
      const result = preview(state.home, state.runtime);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout.toString());
      expect(report.changes).toEqual([]);
      expect(report.conflicts[0]).toContain("other");
      expect(await readFile(state.destination)).toEqual(before);
      expect(existsSync(join(state.runtime, ".last-rendered"))).toBe(false);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("fails closed on a destination symlink that leaves the home directory instead of offering actionable changes", async () => {
    const state = await fixture();
    try {
      const outside = join(state.root, "outside.md");
      await Bun.write(outside, "Foreign instructions.\n");
      await rm(state.destination);
      await symlink(outside, state.destination);
      const targetBefore = await readFile(state.target);
      const outsideBefore = await readFile(outside);
      const result = preview(state.home, state.runtime);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout.toString());
      expect(report.changes).toEqual([]);
      expect(report.conflicts.join(" ")).toContain("outside your home directory");
      expect(await readFile(state.target)).toEqual(targetBefore);
      expect(await readFile(outside)).toEqual(outsideBefore);
      expect(existsSync(join(state.runtime, ".last-rendered"))).toBe(false);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("reports external manager ownership on the canonical Codex carrier", async () => {
    const state = await fixture();
    try {
      const carrier = join(state.home, ".codex", "AGENTS.md");
      await mkdir(join(state.home, ".codex"), { recursive: true });
      await mkdir(join(state.home, ".gentle-ai"), { recursive: true });
      await Bun.write(carrier, "gentle-ai codex persona\n");
      await Bun.write(join(state.home, ".gentle-ai", "state.json"), `${JSON.stringify({
        installed_agents: ["codex"],
        persona: "neutral",
      })}\n`);
      await Bun.write(state.target, (await readFile(state.target, "utf8")).replace(state.destination, carrier));
      await adopt(state.runtime);
      const before = await readFile(carrier);
      const result = preview(state.home, state.runtime);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout.toString());
      expect(report.changes).toEqual([]);
      expect(report.conflicts.join(" ")).toContain("whole-file-intersection");
      expect(await readFile(carrier)).toEqual(before);
      expect(existsSync(join(state.runtime, ".last-rendered"))).toBe(false);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("import guidance leads to read-only preview before any binding change", async () => {
    const state = await fixture();
    try {
      const source = join(state.root, "source", "AGENTS.md");
      const draft = join(state.root, "draft");
      await mkdir(join(state.root, "source"), { recursive: true });
      await Bun.write(source, "# AGENTS.md\n\n## Rules\n\nVerify before editing.\n");
      const result = Bun.spawnSync({
        cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "import", "example", "--source", source, "--out", draft, "--target", "codex"],
        cwd: repo,
        env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      const output = result.stdout.toString();
      const manifest = join(draft, "gentlesmith.profile.yaml");
      expect(output).toContain(`gentlesmith v1 preview --profile '${manifest}' --target 'codex' --json`);
      expect(output).toContain("run its exact nextAction");
      expect(output).not.toContain("--preview-hash <hash-from-preview>");
      expect(output).not.toContain("apply support is not available yet");
      expect(output).not.toContain("gentlesmith target set-profile");
      expect(await readFile(state.target, "utf8")).toContain("profile: existing-profile");
      const json = Bun.spawnSync({
        cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), "import", "example", "--source", source, "--out", join(state.root, "draft-json"), "--target", "codex", "--json"],
        cwd: repo,
        env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(json.exitCode).toBe(0);
      const summary = JSON.parse(json.stdout.toString());
      expect(summary.nextCommands.previewTarget).toContain("gentlesmith v1 preview --profile");
      expect(summary.nextCommands.applyPreview).toBeUndefined();
      expect(summary.nextStep).toContain("nextAction");
      expect(summary.nextCommands.bindTarget).toBeUndefined();
      expect(summary.nextCommands.applySync).toBeUndefined();
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });
});

test.each(["writeFile", "chmod", "sync"])("failed preview %s is unpublished and a regular retry succeeds", async phase => {
  const state = await fixture();
  try {
    const registration = (await readTargetRegistration(state.runtime, "codex"))!;
    const paths = [state.target, state.destination, registration.recordPath];
    const before = await Promise.all(paths.map(path => readFile(path)));
    const modes = await Promise.all(paths.map(async path => (await stat(path)).mode));
    const cache = join(state.runtime, "previews/profile-v1");
    const entry = join(repo, "bin/distribute.ts");
    const script = join(state.root, "fail-preview.ts");
    const args = ["v1", "preview", "--profile", profile, "--target", "codex", "--json"];
    await Bun.write(script, `import { mock } from "bun:test";
import * as fs from "node:fs/promises";
const originalOpen = fs.open;
mock.module("node:fs/promises", () => ({ ...fs, open: async (...args) => {
  const handle = await originalOpen(...args);
  if (args[1] !== "wx" || !String(args[0]).startsWith(${JSON.stringify(cache)})) return handle;
  return new Proxy(handle, { get(target, key) {
    if (key === ${JSON.stringify(phase)}) return async () => {
      if (key === "writeFile") await target.writeFile("{");
      throw Object.assign(new Error("Injected preview persistence failure"), { code: "EIO" });
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  }});
}}));
`);
    const failed = Bun.spawnSync([process.execPath, "--preload", script, entry, ...args], { cwd: repo,
      env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime }, stdout: "pipe", stderr: "pipe" });
    expect(failed.exitCode).toBe(0);
    expect(JSON.parse(failed.stdout.toString()).conflicts.join(" ")).toContain("Injected preview persistence failure");
    expect(await readdir(cache)).toEqual([]);
    expect(await Promise.all(paths.map(path => readFile(path)))).toEqual(before);
    const retry = JSON.parse(preview(state.home, state.runtime).stdout.toString());
    expect(retry.conflicts).toEqual([]);
    expect(retry.previewHash).toMatch(/^[a-f0-9]{64}$/);
    const record = JSON.parse(await readFile(retry.previewPath, "utf8"));
    expect(record.sha256).toBe(createHash("sha256").update(JSON.stringify(record.payload)).digest("hex"));
    expect((await stat(retry.previewPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(preview(state.home, state.runtime).stdout.toString()).previewHash).toBe(retry.previewHash);
    expect(await Promise.all(paths.map(path => readFile(path)))).toEqual(before);
    expect(await Promise.all(paths.map(async path => (await stat(path)).mode))).toEqual(modes);
  } finally { await rm(state.root, { recursive: true, force: true }); }
});
