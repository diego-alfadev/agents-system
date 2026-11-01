import { existsSync } from "node:fs";
import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTargetDefinition,
  previewTargetAdoption,
  applyTargetAdoption,
  readTargetRegistration,
} from "../src/application/target-registration";

const repo = join(import.meta.dir, "..");
const profile = join(import.meta.dir, "fixtures/profile-v1/basic/gentlesmith.profile.yaml");

async function fixture(registered = true) {
  const root = await mkdtemp(join(tmpdir(), "v1-authority-"));
  const runtime = join(root, "runtime");
  const home = join(root, "home");
  const target = join(runtime, "targets/codex.yaml");
  const destination = join(root, "AGENTS.md");
  await mkdir(join(runtime, "targets"), { recursive: true });
  await mkdir(home);
  const bytes = Buffer.from([
    "# operator note", "agent: codex", "profile: 'old'  # inline comment",
    `destination: ${JSON.stringify(destination)}`, "mode: managed-block",
    "enabled: true", "custom: { value: keep }", "",
  ].join("\r\n"));
  if (registered) await createTargetDefinition(runtime, "codex", bytes);
  else await Bun.write(target, bytes);
  await Bun.write(destination, "Human café.\r\n<!-- gentle-ai:persona -->\nForeign persona\n<!-- /gentle-ai:persona -->\n\nTail  ");
  const run = (args: string[], env: Record<string, string> = {}) => Bun.spawnSync({
    cmd: [process.execPath, "run", join(repo, "bin/distribute.ts"), ...args],
    cwd: repo,
    env: { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const preview = () => JSON.parse(run([
    "v1", "preview", "--profile", profile, "--target", "codex", "--json",
  ]).stdout.toString());
  const apply = (hash: string, env: Record<string, string> = {}) => run([
    "v1", "apply", "--profile", profile, "--target", "codex", "--preview-hash", hash, "--apply", "--json",
  ], env);
  return { root, runtime, home, target, destination, bytes, run, preview, apply };
}

async function dispose(state: Awaited<ReturnType<typeof fixture>>) {
  await rm(state.root, { recursive: true, force: true });
}

test("unregistered existing definitions require explicit one-time adoption", async () => {
  const s = await fixture(false);
  try {
    const p = s.preview();
    expect(p.previewHash).toBeUndefined();
    expect(p.conflicts.join(" ")).toContain("target adopt");
    expect(await readFile(s.target)).toEqual(s.bytes);
    const adoption = await previewTargetAdoption(s.runtime, "codex");
    await applyTargetAdoption(s.runtime, "codex", adoption.previewHash);
    expect(s.preview().conflicts).toEqual([]);
    expect(s.apply(s.preview().previewHash).exitCode).toBe(0);
    expect(await readTargetRegistration(s.runtime, "codex")).not.toBeNull();
  } finally { await dispose(s); }
});

test("exact scalar and foreign bytes survive registered apply; registration advances and receipt replays", async () => {
  const s = await fixture();
  try {
    const before = await readFile(s.destination);
    const p = s.preview();
    expect(p.conflicts).toEqual([]);
    expect(p.previewPath).toBeString();
    expect(s.apply(p.previewHash).exitCode).toBe(0);
    expect(await readFile(s.target, "utf8")).toBe(s.bytes.toString().replace("'old'", JSON.stringify(profile)));
    expect((await readFile(s.destination)).subarray(0, before.length)).toEqual(before);
    expect(await readTargetRegistration(s.runtime, "codex")).not.toBeNull();
    expect(s.apply(p.previewHash).exitCode).toBe(0);
  } finally { await dispose(s); }
});

test("tampered persisted preview cannot be applied", async () => {
  const s = await fixture();
  try {
    const p = s.preview();
    expect(p.previewPath).toBeString();
    await Bun.write(p.previewPath, "{}\n");
    expect(s.apply(p.previewHash).exitCode).not.toBe(0);
    expect(await readFile(s.target)).toEqual(s.bytes);
  } finally { await dispose(s); }
});

test("same bytes replacement invalidates registration and requests re-adoption", async () => {
  const s = await fixture();
  try {
    const p = s.preview();
    const replacement = join(s.root, "replace.yaml");
    await Bun.write(replacement, s.bytes);
    await chmod(replacement, 0o600);
    await rename(replacement, s.target);
    expect(s.apply(p.previewHash).exitCode).not.toBe(0);
    expect(s.preview().conflicts.join(" ")).toContain("target adopt");
  } finally { await dispose(s); }
});

test("nested managed regions cannot become own-region write authority", async () => {
  const s = await fixture();
  try {
    await Bun.write(s.destination, [
      "<!-- gentle-ai:persona -->", "<!-- gentle-ai-overlay:gentlesmith -->", "Nested",
      "<!-- /gentle-ai-overlay:gentlesmith -->", "<!-- /gentle-ai:persona -->",
    ].join("\n"));
    const p = s.preview();
    expect(p.previewHash).toBeUndefined();
    expect(p.conflicts.length).toBeGreaterThan(0);
  } finally { await dispose(s); }
});

test("failure compensation restores target bytes and usable prior registration", async () => {
  const s = await fixture();
  try {
    const p = s.preview();
    expect(s.apply(p.previewHash, { GENTLESMITH_V1_FAIL_AFTER_TARGET_WRITE: "1" }).exitCode).not.toBe(0);
    expect(await readFile(s.target)).toEqual(s.bytes);
    expect(await readTargetRegistration(s.runtime, "codex")).not.toBeNull();
    expect(s.preview().conflicts).toEqual([]);
  } finally { await dispose(s); }
});

test("crash recovery restores exact scalar bytes and registered source", async () => {
  const s = await fixture();
  try {
    const p = s.preview();
    expect(s.apply(p.previewHash, { GENTLESMITH_V1_TEST_EXIT_AFTER_TARGET_WRITE: "1" }).exitCode).toBe(86);
    expect(s.run(["v1", "recover", "--target", "codex", "--apply"]).exitCode).toBe(0);
    expect(await readFile(s.target)).toEqual(s.bytes);
    expect(await readTargetRegistration(s.runtime, "codex")).not.toBeNull();
  } finally { await dispose(s); }
});

test("carrier parent alias retarget blocks apply even with equal bytes", async () => {
  const s = await fixture();
  try {
    const one = join(s.root, "one"), two = join(s.root, "two"), alias = join(s.root, "alias");
    await mkdir(one); await mkdir(two);
    const source = await readFile(s.destination);
    await Bun.write(join(one, "AGENTS.md"), source);
    await Bun.write(join(two, "AGENTS.md"), source);
    await symlink(one, alias);
    await rm(s.target);
    await createTargetDefinition(s.runtime, "codex", Buffer.from(s.bytes.toString().replace(s.destination, join(alias, "AGENTS.md"))));
    const p = s.preview();
    expect(p.conflicts).toEqual([]);
    await rm(alias); await symlink(two, alias);
    expect(s.apply(p.previewHash).exitCode).not.toBe(0);
    expect(await readFile(join(two, "AGENTS.md"))).toEqual(source);
  } finally { await dispose(s); }
});

test("recovery rejects equal-byte target inode replacement after crash", async () => {
  const s = await fixture();
  try {
    const p = s.preview();
    expect(s.apply(p.previewHash, { GENTLESMITH_V1_TEST_EXIT_AFTER_TARGET_WRITE: "1" }).exitCode).toBe(86);
    const applied = await readFile(s.target), replacement = join(s.root, "same.yaml");
    await Bun.write(replacement, applied);
    await chmod(replacement, 0o600);
    await rename(replacement, s.target);
    expect(s.run(["v1", "recover", "--target", "codex", "--apply"]).exitCode).not.toBe(0);
    expect(await readFile(s.target)).toEqual(applied);
  } finally { await dispose(s); }
});

test("receipt corruption cannot authorize no-op replay", async () => {
  const s = await fixture();
  try {
    const p = s.preview();
    expect(s.apply(p.previewHash).exitCode).toBe(0);
    const receipt = join(s.runtime, "transactions/profile-v1/completed", `codex-${p.previewHash}`, "applied.json");
    await Bun.write(receipt, `${await readFile(receipt, "utf8")} `);
    expect(s.apply(p.previewHash).exitCode).not.toBe(0);
  } finally { await dispose(s); }
});

test("failed compensation never registers a concurrent original-byte replacement inode", async () => {
  const s = await fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const p = s.preview();
    const tx = join(s.runtime, "transactions/profile-v1/codex");
    child = Bun.spawn({
      cmd: [process.execPath, "run", join(repo, "bin/distribute.ts"), "v1", "apply", "--profile", profile,
        "--target", "codex", "--preview-hash", p.previewHash, "--apply"],
      cwd: repo,
      env: { ...process.env, HOME: s.home, GENTLESMITH_HOME: s.runtime,
        GENTLESMITH_V1_TEST_PAUSE_AFTER_TARGET_WRITE_MS: "600", GENTLESMITH_V1_FAIL_AFTER_TARGET_WRITE: "1" },
      stdout: "ignore", stderr: "ignore",
    });
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await Bun.file(join(tx, "target.written")).exists()) break;
      await Bun.sleep(10);
    }
    expect(await Bun.file(join(tx, "target.written")).exists()).toBe(true);
    const record = join(s.runtime, ".target-authority/records/codex.json");
    const registrationAtPause = await readFile(record);
    const replacement = join(s.root, "concurrent.yaml");
    await Bun.write(replacement, s.bytes);
    await chmod(replacement, 0o600);
    await rename(replacement, s.target);
    expect(await child.exited).not.toBe(0);
    expect(await readFile(s.target)).toEqual(s.bytes);
    expect(await readFile(record)).toEqual(registrationAtPause);
    await expect(readTargetRegistration(s.runtime, "codex")).rejects.toThrow();
    expect(await Bun.file(join(tx, "journal.json")).exists()).toBe(true);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (child) await child.exited;
    await dispose(s);
  }
});

test.each(["parent-alias", "hardlink"])("public v1 rejects a %s destination overlapping its manifest", async (kind) => {
  const s = await fixture();
  try {
    const source = join(s.root, "source");
    await import("node:fs/promises").then(({ cp }) => cp(join(import.meta.dir, "fixtures/profile-v1/basic"), source, { recursive: true }));
    const manifest = join(source, "gentlesmith.profile.yaml");
    const alias = join(s.root, "source-alias");
    let destination: string;
    if (kind === "parent-alias") {
      await symlink(source, alias);
      destination = join(alias, "gentlesmith.profile.yaml");
    } else {
      destination = join(s.root, "linked-manifest.yaml");
      await import("node:fs/promises").then(({ link }) => link(manifest, destination));
    }
    await rm(s.target);
    await createTargetDefinition(s.runtime, "codex", Buffer.from(s.bytes.toString().replace(s.destination, destination)));
    const sourceBefore = await readFile(manifest), targetBefore = await readFile(s.target);
    const result = s.run(["v1", "preview", "--profile", manifest, "--target", "codex", "--json"]);
    expect(result.exitCode).toBe(0);
    const preview = JSON.parse(result.stdout.toString());
    expect(preview.previewHash).toBeUndefined();
    expect(preview.conflicts.length).toBeGreaterThan(0);
    expect(s.run(["v1", "apply", "--profile", manifest, "--target", "codex",
      "--preview-hash", preview.previewHash ?? "0".repeat(64), "--apply"]).exitCode).not.toBe(0);
    expect(await readFile(manifest)).toEqual(sourceBefore);
    expect(await readFile(s.target)).toEqual(targetBefore);
  } finally { await dispose(s); }
});

test("lock-time alias retarget onto a manifest preserves all source bytes", async () => {
  const s = await fixture();
  try {
    const source = join(s.root, "source"), carrier = join(s.root, "carrier"), alias = join(s.root, "carrier-alias");
    await import("node:fs/promises").then(({ cp }) => cp(join(import.meta.dir, "fixtures/profile-v1/basic"), source, { recursive: true }));
    await mkdir(carrier);
    const manifest = join(source, "gentlesmith.profile.yaml");
    const destination = join(alias, "gentlesmith.profile.yaml");
    await Bun.write(join(carrier, "gentlesmith.profile.yaml"), "Human instructions.\n");
    await symlink(carrier, alias);
    await rm(s.target);
    await createTargetDefinition(s.runtime, "codex", Buffer.from(s.bytes.toString().replace(s.destination, destination)));
    const previewResult = s.run(["v1", "preview", "--profile", manifest, "--target", "codex", "--json"]);
    const preview = JSON.parse(previewResult.stdout.toString());
    expect(preview.conflicts).toEqual([]);
    const sourceBefore = await readFile(manifest), targetBefore = await readFile(s.target);
    const child = Bun.spawn({
      cmd: [process.execPath, "run", join(repo, "bin/distribute.ts"), "v1", "apply", "--profile", manifest,
        "--target", "codex", "--preview-hash", preview.previewHash, "--apply"],
      cwd: repo,
      env: { ...process.env, HOME: s.home, GENTLESMITH_HOME: s.runtime, GENTLESMITH_V1_TEST_PAUSE_AFTER_BACKUP_MS: "600" },
      stdout: "pipe", stderr: "pipe",
    });
    const journal = join(s.runtime, "transactions/profile-v1/codex/journal.json");
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await Bun.file(journal).exists()) break;
      await Bun.sleep(10);
    }
    expect(await Bun.file(journal).exists()).toBe(true);
    await rm(alias); await symlink(source, alias);
    expect(await child.exited).not.toBe(0);
    expect(await readFile(manifest)).toEqual(sourceBefore);
    expect(await readFile(s.target)).toEqual(targetBefore);
  } finally { await dispose(s); }
});


for (const phase of ["before-validation", "before-seal"]) {
  test(`pre-publication crash at ${phase} recovers without changing resources`, async () => {
    const s = await fixture();
    try {
      const before = await readFile(s.destination);
      const registration = await readTargetRegistration(s.runtime, "codex");
      const record = await readFile(registration!.recordPath);
      const modes = [(await stat(s.target)).mode, (await stat(s.destination)).mode];
      const p = s.preview();
      expect(s.apply(p.previewHash, { GENTLESMITH_V1_TEST_EXIT_DURING_PREPARATION: phase }).exitCode).toBe(86);
      expect(await readFile(s.target)).toEqual(s.bytes);
      expect(await readFile(s.destination)).toEqual(before);
      expect(await readFile(registration!.recordPath)).toEqual(record);
      const txRoot = join(s.runtime, "transactions/profile-v1");
      const stage = join(txRoot, (await readdir(txRoot)).find(n => n.startsWith(".preparing-"))!);
      const staged = await Promise.all((await readdir(stage)).sort().map(async name => [name, (await readFile(join(stage, name))).toString("base64")]));
      const recovered = s.run(["v1", "recover", "--target", "codex", "--apply", "--json"]);
      expect(recovered.exitCode).toBe(0);
      const result = JSON.parse(recovered.stdout.toString());
      expect(result.preparationOnly).toBe(true);
      expect(result.preparationPath).toBe(stage);
      expect(await Promise.all((await readdir(stage)).sort().map(async name => [name, (await readFile(join(stage, name))).toString("base64")]))).toEqual(staged);
      expect([(await stat(s.target)).mode, (await stat(s.destination)).mode]).toEqual(modes);
      expect((await readdir(join(s.runtime, ".target-authority"))).includes(".lock")).toBe(false);
      expect(await readFile(s.target)).toEqual(s.bytes);
      expect(await readFile(s.destination)).toEqual(before);
      expect(await readFile(registration!.recordPath)).toEqual(record);
      expect(s.apply(s.preview().previewHash).exitCode).toBe(0);
    } finally { await dispose(s); }
  });
}


for (const tamper of ["token", "target", "preparation", "published-journal"]) {
  test(`pre-publication recovery refuses ${tamper} without clearing evidence`, async () => {
    const s = await fixture();
    try {
      const p = s.preview();
      expect(s.apply(p.previewHash, { GENTLESMITH_V1_TEST_EXIT_DURING_PREPARATION: "before-seal" }).exitCode).toBe(86);
      const txRoot = join(s.runtime, "transactions/profile-v1");
      const stage = join(txRoot, (await readdir(txRoot)).find(n => n.startsWith(".preparing-"))!);
      const lockPath = join(s.runtime, ".target-authority/.lock");
      const descriptor = JSON.parse(await readFile(lockPath, "utf8"));
      if (tamper === "token") descriptor.lockToken = "00000000-0000-0000-0000-000000000000";
      if (tamper === "target") descriptor.targetName = "other";
      if (tamper === "token" || tamper === "target") await Bun.write(lockPath, JSON.stringify(descriptor));
      if (tamper === "preparation") await Bun.write(join(stage, "preparation.json"), "{}\n");
      if (tamper === "published-journal") await rename(stage, join(txRoot, "codex"));
      const registration = (await readTargetRegistration(s.runtime, "codex"))!;
      const paths = [lockPath, s.target, s.destination, registration.recordPath];
      const before = await Promise.all(paths.map(path => readFile(path)));
      const rejected = s.run(["v1", "recover", "--target", "codex", "--apply", "--json"]);
      expect(rejected.exitCode).not.toBe(0);
      expect(await Promise.all(paths.map(path => readFile(path)))).toEqual(before);
    } finally { await dispose(s); }
  });
}

test.each(["completed", "root"])("completion sync failure at %s retains coherent applied state and permits exact replay", async phase => {
  const s = await fixture();
  try {
    const originalDestination = await readFile(s.destination);
    const originalModes = [(await stat(s.target)).mode, (await stat(s.destination)).mode];
    const p = s.preview();
    const txRoot = join(s.runtime, "transactions/profile-v1");
    const completed = join(txRoot, "completed", `codex-${p.previewHash}`);
    const failPath = phase === "completed" ? join(txRoot, "completed") : txRoot;
    const marker = join(s.root, "completion-sync-fault");
    const script = join(s.root, "fail-completion.ts");
    const entry = join(repo, "bin/distribute.ts");
    const args = ["v1", "apply", "--profile", profile, "--target", "codex", "--preview-hash", p.previewHash, "--apply", "--json"];
    await Bun.write(script, `import { mock } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
const originalOpen = fs.open;
let injected = false;
mock.module("node:fs/promises", () => ({ ...fs, open: async (...args) => {
  const handle = await originalOpen(...args);
  if (injected || args[1] !== "r" || String(args[0]) !== ${JSON.stringify(failPath)} || !existsSync(${JSON.stringify(completed)})) return handle;
  return new Proxy(handle, { get(target, key) {
    if (key === "sync") return async () => {
      injected = true;
      await fs.writeFile(${JSON.stringify(marker)}, "injected after completion publication");
      throw Object.assign(new Error("Injected completion sync failure"), { code: "EIO" });
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  }});
}}));
`);
    const failed = Bun.spawnSync([process.execPath, "--preload", script, entry, ...args], { cwd: repo,
      env: { ...process.env, HOME: s.home, GENTLESMITH_HOME: s.runtime }, stdout: "pipe", stderr: "pipe" });
    expect(failed.exitCode).not.toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(failed.stderr.toString()).toContain("Injected completion sync failure");
    expect(await readFile(s.target, "utf8")).toBe(s.bytes.toString().replace("'old'", JSON.stringify(profile)));
    expect((await readFile(s.destination)).subarray(0, originalDestination.length)).toEqual(originalDestination);
    expect([(await stat(s.target)).mode, (await stat(s.destination)).mode]).toEqual(originalModes);
    const registration = (await readTargetRegistration(s.runtime, "codex"))!;
    const paths = [s.target, s.destination, registration.recordPath];
    const after = await Promise.all(paths.map(path => readFile(path)));
    expect(existsSync(join(txRoot, "codex"))).toBe(false);
    expect(await readFile(join(completed, "target.before"))).toEqual(s.bytes);
    expect(await readFile(join(completed, "destination.before"))).toEqual(originalDestination);
    const replay = s.apply(p.previewHash);
    expect(replay.exitCode).toBe(0);
    expect(JSON.parse(replay.stdout.toString()).status).toBe("unchanged");
    expect(await Promise.all(paths.map(path => readFile(path)))).toEqual(after);
    expect(failed.stderr.toString()).toContain("Retry the exact reviewed apply command");
    expect(failed.stderr.toString()).toContain("do not run v1 recover");
  } finally { await dispose(s); }
});
