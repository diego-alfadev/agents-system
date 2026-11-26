import { readdir } from "node:fs/promises";
import { basename } from "node:path";
import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTargetDefinition, readTargetRegistration } from "../src/application/target-registration";

const repo = join(import.meta.dir, "..");

async function fixture(options: { absent?: boolean; mode?: string; filename?: string; workspaceAlias?: boolean; agent?: "codex" | "claude" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "v1-undo-"));
  const runtime = join(root, "runtime"), home = join(root, "home"), bundle = join(root, "bundle");
  const agent = options.agent ?? "codex";
  const workspace = join(root, "workspace"), alias = join(root, "workspace-alias");
  if (options.workspaceAlias) {
    await mkdir(workspace);
    await symlink(workspace, alias, "dir");
  }
  const destination = join(options.workspaceAlias ? alias : join(home, `.${agent}`), options.filename ?? (agent === "claude" ? "CLAUDE.md" : "AGENTS.md"));
  const target = join(runtime, "targets", `${agent}.yaml`);
  const profile = join(bundle, "gentlesmith.profile.yaml");
  await mkdir(join(home, `.${agent}`), { recursive: true });
  await mkdir(join(runtime, "targets"), { recursive: true });
  await mkdir(bundle);
  await writeFile(profile, `schemaVersion: 1\nname: sample\nartifacts: []\ntargets:\n  ${agent}:\n    adapter: markdown-managed-block\n`);
  const targetBefore = Buffer.from([
    "# operator note", `agent: ${agent}`, "profile: 'old'  # scalar spelling",
    `destination: ${JSON.stringify(destination)}`, `mode: ${options.mode ?? "managed-block"}`,
    "enabled: true", "custom: { value: keep }", "",
  ].join("\r\n"));
  await createTargetDefinition(runtime, agent, targetBefore);
  const destinationBefore = Buffer.from("Human café.\r\n<!-- gentle-ai:persona -->\nForeign persona\n<!-- /gentle-ai:persona -->\n\nTail  ");
  if (!options.absent) {
    await writeFile(destination, destinationBefore);
    await chmod(destination, 0o600);
  }
  const env = { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, PATH: "" };
  const command = [process.execPath, "run", join(repo, "bin", "distribute.ts")];
  const run = (args: string[]) => Bun.spawnSync({ cmd: [...command, ...args], cwd: options.workspaceAlias ? workspace : root, env, stdout: "pipe", stderr: "pipe" });
  const previewForward = () => run(["v1", "preview", "--profile", profile, "--target", agent, "--json"]);
  const forwardPreview = previewForward();
  expect([forwardPreview.exitCode, forwardPreview.stderr.toString()]).toEqual([0, ""]);
  const transaction = JSON.parse(forwardPreview.stdout.toString()).previewHash as string;
  expect(transaction).toMatch(/^[a-f0-9]{64}$/);
  const forward = (json = true) => run(["v1", "apply", "--profile", profile, "--target", agent, "--preview-hash", transaction, "--apply", ...(json ? ["--json"] : [])]);
  const applied = forward();
  expect([applied.exitCode, applied.stderr.toString()]).toEqual([0, ""]);
  const tx = join(runtime, "transactions", "profile-v1", "completed", `${agent}-${transaction}`);
  const flags = ["v1", "undo", agent, "--transaction", transaction];
  const preview = () => run([...flags, "--json"]);
  const apply = (hash: string) => run([...flags, "--apply", "--expect-undo-sha", hash, "--json"]);
  return { root, runtime, home, bundle, destination, target, targetBefore, destinationBefore, transaction, tx, flags,
    env, command, run, forward, forwardPreview, previewForward, applied, preview, apply };
}

test.each(["claude", "codex"] as const)("public %s undo accepts an aliased workspace directory and restores exact state", async agent => {
  const s = await fixture({ agent, workspaceAlias: true });
  try {
    const targetAfter = await readFile(s.target), destinationAfter = await readFile(s.destination);
    const registrationAfter = (await readTargetRegistration(s.runtime, agent))!.recordHash;
    const p = report(s.preview());
    expect(p.undoHash).toMatch(/^[a-f0-9]{64}$/);
    expect(await readFile(s.target)).toEqual(targetAfter);
    expect(await readFile(s.destination)).toEqual(destinationAfter);
    expect((await readTargetRegistration(s.runtime, agent))!.recordHash).toBe(registrationAfter);
    expect(report(s.apply(p.undoHash)).status).toBe("undone");
    expect(await readFile(s.target)).toEqual(s.targetBefore);
    expect(await readFile(s.destination)).toEqual(s.destinationBefore);
    expect((await lstat(s.destination)).mode & 0o777).toBe(0o600);
    expect((await readTargetRegistration(s.runtime, agent))!.recordHash).not.toBe(registrationAfter);
    expect(await Bun.file(join(s.tx, "undo.applied.json")).exists()).toBe(true);
    expect(report(s.apply(p.undoHash)).status).toBe("unchanged");
  } finally { await dispose(s); }
});

test("a recognized leaf symlink does not authorize an unrelated regular undo destination", async () => {
  const s = await fixture({ filename: "unrelated.txt" });
  try {
    await symlink(s.destination, join(s.home, ".codex", "AGENTS.md"));
    const before = await Promise.all([s.target, s.destination].map(path => readFile(path)));
    const registration = (await readTargetRegistration(s.runtime, "codex"))!.recordHash;
    const result = s.preview();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("Completed undo destination is not a recognized instruction path");
    expect(await Promise.all([s.target, s.destination].map(path => readFile(path)))).toEqual(before);
    expect((await readTargetRegistration(s.runtime, "codex"))!.recordHash).toBe(registration);
    expect(await Bun.file(join(s.tx, "undo.started")).exists()).toBe(false);
    expect(await Bun.file(join(s.tx, "undo.applied.json")).exists()).toBe(false);
  } finally { await dispose(s); }
});

async function dispose(s: Awaited<ReturnType<typeof fixture>>) { await rm(s.root, { recursive: true, force: true }); }
function report(result: { exitCode: number; stderr: Uint8Array; stdout: Uint8Array }) {
  expect([result.exitCode, Buffer.from(result.stderr).toString()]).toEqual([0, ""]);
  return JSON.parse(Buffer.from(result.stdout).toString());
}

test("forward JSON offers an exact JSON apply without changing the legacy command", async () => {
  const s = await fixture({ agent: "claude", workspaceAlias: true });
  try {
    const p = report(s.forwardPreview);
    const legacy = `gentlesmith v1 apply --profile '${p.manifest}' --target 'claude' --preview-hash '${s.transaction}' --apply`;
    expect(p.nextAction).toBe(legacy);
    expect(p.nextActionJson).toBe(`${legacy} --json`);
  } finally { await dispose(s); }
});

test("apply JSON hands off the completed receipt and inverse preview on apply and replay", async () => {
  const s = await fixture({ agent: "claude", workspaceAlias: true });
  try {
    const a = report(s.applied);
    expect(a.status).toBe("applied");
    expect(a.receiptPath).toBe(join(s.tx, "applied.json"));
    expect(JSON.parse(await readFile(a.receiptPath, "utf8")).previewHash).toBe(s.transaction);
    expect(a.undoPreviewAction).toBe(`gentlesmith v1 undo 'claude' --transaction '${s.transaction}' --json`);
    const replay = report(s.forward());
    expect(replay).toEqual({ status: "unchanged", target: "claude", previewHash: s.transaction,
      receiptPath: a.receiptPath, undoPreviewAction: a.undoPreviewAction });
    const human = s.forward(false);
    expect([human.exitCode, human.stderr.toString(), human.stdout.toString()]).toEqual(
      [0, "", "Profile v1 unchanged: claude (matching applied receipt)\n"]);
    expect(await Bun.file(join(s.tx, "undo.started")).exists()).toBe(false);
  } finally { await dispose(s); }
});

test("JSON undo hands off its exact sealed receipt without changing the legacy action", async () => {
  const s = await fixture();
  try {
    const p = report(s.preview());
    const legacy = `gentlesmith v1 undo 'codex' --transaction '${s.transaction}' --apply --expect-undo-sha '${p.undoHash}'`;
    expect(p.nextAction).toBe(legacy);
    expect(p.nextActionJson).toBe(`${legacy} --json`);
    expect(p.receiptPath).toBeUndefined();
    const a = report(s.run(p.nextActionJson.replace(/^gentlesmith /, "").split(" ").map((arg: string) => arg.replace(/^'|'$/g, ""))));
    expect(a.status).toBe("undone");
    expect(a.nextActionJson).toBeUndefined();
    expect(a.receiptPath).toBe(join(s.tx, "undo.applied.json"));
    const sealed = JSON.parse(await readFile(a.receiptPath, "utf8"));
    expect(sealed.sha256).toBe(new Bun.CryptoHasher("sha256").update(JSON.stringify(sealed.payload)).digest("hex"));
    expect(sealed.payload.transactionHash).toBe(s.transaction);
    expect(sealed.payload.undoHash).toBe(p.undoHash);
    expect(await readFile(s.destination)).toEqual(s.destinationBefore);
    expect(await readFile(s.target)).toEqual(s.targetBefore);
    const replay = report(s.apply(p.undoHash));
    expect([replay.status, replay.receiptPath]).toEqual(["unchanged", a.receiptPath]);
    expect(await readFile(replay.receiptPath, "utf8")).toBe(await readFile(a.receiptPath, "utf8"));
    const noApply = report(s.preview());
    expect(noApply.receiptPath).toBeUndefined();
    expect(noApply.nextActionJson).toBeUndefined();
    const human = s.run([...s.flags, "--apply", "--expect-undo-sha", p.undoHash]);
    expect([human.exitCode, human.stderr.toString(), human.stdout.toString()]).toEqual([0, "",
      `Profile v1 undo unchanged: codex\nTransaction: ${s.transaction}\nUndo hash: ${p.undoHash}\nDestination: ${s.destination}\nRestore destination: bytes\nExact completed undo verified. Original backups and undo evidence are retained.\n`]);
    await writeFile(a.receiptPath, "{}");
    const invalid = s.apply(p.undoHash);
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.stdout.toString()).toBe("");
    expect(await readFile(s.destination)).toEqual(s.destinationBefore);
    expect(await readFile(s.target)).toEqual(s.targetBefore);
  } finally { await dispose(s); }
});

test("conflicted forward preview exposes no JSON apply action", async () => {
  const s = await fixture();
  try {
    const drifted = Buffer.concat([await readFile(s.target), Buffer.from("\n# deliberate registration drift\n")]);
    const destination = await readFile(s.destination);
    await writeFile(s.target, drifted);
    const p = report(s.previewForward());
    expect(p.conflicts.length).toBeGreaterThan(0);
    expect(p.nextActionJson).toBeUndefined();
    expect(p.nextAction).toBe("Resolve conflicts, then preview again. No binding or destination was changed.");
    expect(await readFile(s.target)).toEqual(drifted);
    expect(await readFile(s.destination)).toEqual(destination);
  } finally { await dispose(s); }
});

for (const mode of ["managed-block", "prepend"]) {
  test(`public ${mode} undo previews exact inverse, restores bytes/mode/registration and replays`, async () => {
    const s = await fixture({ mode });
    try {
      const targetAfter = await readFile(s.target), destinationAfter = await readFile(s.destination);
      const registrationAfter = (await readTargetRegistration(s.runtime, "codex"))!.recordHash;
      const p = report(s.preview());
      expect(p.undoHash).toMatch(/^[a-f0-9]{64}$/);
      expect(p.undoHash).not.toBe(s.transaction);
      expect(p.nextAction).toContain(`--expect-undo-sha '${p.undoHash}'`);
      expect(await readFile(s.target)).toEqual(targetAfter);
      expect(await readFile(s.destination)).toEqual(destinationAfter);
      expect((await readTargetRegistration(s.runtime, "codex"))!.recordHash).toBe(registrationAfter);
      expect(report(s.apply(p.undoHash)).status).toBe("undone");
      expect(await readFile(s.target)).toEqual(s.targetBefore);
      expect(await readFile(s.destination)).toEqual(s.destinationBefore);
      expect((await lstat(s.destination)).mode & 0o777).toBe(0o600);
      const restored = (await readTargetRegistration(s.runtime, "codex"))!;
      expect(restored.resource.ino).toBe((await lstat(s.target)).ino);
      expect(restored.recordHash).not.toBe(registrationAfter);
      expect(report(s.apply(p.undoHash)).status).toBe("unchanged");
      expect(report(s.preview()).undoHash).toBe(p.undoHash);
      expect(s.forward().exitCode).not.toBe(0);
      expect(await Bun.file(join(s.tx, "target.before")).exists()).toBe(true);
      expect(await Bun.file(join(s.tx, "undo.applied.json")).exists()).toBe(true);
    } finally { await dispose(s); }
  });
}

test("undo removes only the verified transaction-created destination and validates absent-state replay", async () => {
  const s = await fixture({ absent: true });
  try {
    const p = report(s.preview());
    expect(p.restoreDestination).toBe("absent");
    expect(report(s.apply(p.undoHash)).status).toBe("undone");
    expect(await Bun.file(s.destination).exists()).toBe(false);
    expect(await readFile(s.target)).toEqual(s.targetBefore);
    expect(report(s.apply(p.undoHash)).status).toBe("unchanged");
    await writeFile(s.destination, "third party");
    expect(s.apply(p.undoHash).exitCode).not.toBe(0);
    expect(await readFile(s.destination, "utf8")).toBe("third party");
  } finally { await dispose(s); }
});

test("requires exact selector, distinct persisted undo hash and explicit confirmation", async () => {
  const s = await fixture();
  try {
    const p = report(s.preview());
    for (const flags of [
      ["v1", "undo", "codex"], ["v1", "undo", "other", "--transaction", s.transaction],
      [...s.flags, "--apply"], [...s.flags, "--apply", "--expect-undo-sha", s.transaction],
      [...s.flags, "--force"], [...s.flags, "--transaction", s.transaction],
    ]) expect(s.run(flags).exitCode).not.toBe(0);
    await writeFile(p.previewPath, "{}\n");
    expect(s.apply(p.undoHash).exitCode).not.toBe(0);
    expect(await readFile(s.target)).not.toEqual(s.targetBefore);
  } finally { await dispose(s); }
});

// Profile sources are not undo inputs; see profile-v1-undo-chain.test.ts.
for (const resource of ["target", "destination", "backup", "journal", "receipt", "registration"]) {
  test(`undo refuses ${resource} drift/tampering before writes`, async () => {
    const s = await fixture();
    try {
      const p = report(s.preview());
      const after = await readFile(s.destination);
      const paths: Record<string, string> = { target: s.target, destination: s.destination,
        backup: join(s.tx, "destination.before"),
        journal: join(s.tx, "journal.json"), receipt: join(s.tx, "applied.json"),
        registration: (await readTargetRegistration(s.runtime, "codex"))!.recordPath };
      const path = paths[resource]!;
      await writeFile(path, Buffer.concat([await readFile(path), Buffer.from("drift")]));
      expect(s.apply(p.undoHash).exitCode).not.toBe(0);
      if (resource !== "destination") expect(await readFile(s.destination)).toEqual(after);
      expect(await Bun.file(join(s.tx, "undo.started")).exists()).toBe(false);
    } finally { await dispose(s); }
  });
}

test("same-byte destination inode replacement refuses inverse", async () => {
  const s = await fixture();
  try {
    const p = report(s.preview());
    const replacement = `${s.destination}.replacement`;
    await writeFile(replacement, await readFile(s.destination));
    await chmod(replacement, 0o600);
    await rename(replacement, s.destination);
    expect(s.apply(p.undoHash).exitCode).not.toBe(0);
    expect(await readFile(s.target)).not.toEqual(s.targetBefore);
  } finally { await dispose(s); }
});

test("unsupported instruction path and retained lock never authorize undo", async () => {
  const unsupported = await fixture({ filename: "unrelated.txt" });
  try { expect(unsupported.preview().exitCode).not.toBe(0); }
  finally { await dispose(unsupported); }
  const s = await fixture();
  try {
    const p = report(s.preview());
    await writeFile(join(s.runtime, ".target-authority", ".lock"), `${process.pid}\n`);
    expect(s.apply(p.undoHash).exitCode).not.toBe(0);
    expect(await Bun.file(join(s.tx, "undo.started")).exists()).toBe(false);
  } finally { await dispose(s); }
});

test("late manager evidence drift at destination seam blocks write and retains fail-closed evidence", async () => {
  const s = await fixture();
  try {
    const p = report(s.preview()), after = await readFile(s.destination);
    const child = Bun.spawn({ cmd: [...s.command, ...s.flags, "--apply", "--expect-undo-sha", p.undoHash, "--json"],
      cwd: s.root, env: { ...s.env, GENTLESMITH_V1_TEST_PAUSE_UNDO_BEFORE_DESTINATION_MS: "700" }, stdout: "pipe", stderr: "pipe" });
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await Bun.file(join(s.tx, "undo.started")).exists()) break;
      await Bun.sleep(10);
    }
    expect(await Bun.file(join(s.tx, "undo.started")).exists()).toBe(true);
    await mkdir(join(s.home, ".gentle-ai"));
    await writeFile(join(s.home, ".gentle-ai", "state.json"), '{"installed_agents":["codex"],"persona":"neutral"}');
    expect(await child.exited).not.toBe(0);
    expect(await readFile(s.destination)).toEqual(after);
    expect(await readFile(s.target)).not.toEqual(s.targetBefore);
    expect(s.apply(p.undoHash).stderr.toString()).toMatch(/interrupted|incomplete|started/i);
    expect(s.forward().exitCode).not.toBe(0);
  } finally { await dispose(s); }
});

test.each(["writeFile", "sync"])("failed undo preview %s does not poison a regular retry", async phase => {
  const s = await fixture();
  try {
    const cache = join(s.runtime, "previews/profile-v1-undo");
    const paths = [s.target, s.destination, join(s.runtime, ".target-authority/records/codex.json")];
    const before = await Promise.all(paths.map(path => readFile(path)));
    const script = join(s.root, "fail-undo-preview.ts"), entry = join(repo, "bin/distribute.ts");
    const args = ["v1", "undo", "codex", "--transaction", basename(s.tx).slice("codex-".length), "--json"];
    await writeFile(script, `import { mock } from "bun:test";
import * as fs from "node:fs/promises";
const originalOpen = fs.open;
mock.module("node:fs/promises", () => ({ ...fs, open: async (...args) => {
  const handle = await originalOpen(...args);
  if (args[1] !== "wx" || !String(args[0]).startsWith(${JSON.stringify(cache)})) return handle;
  return new Proxy(handle, { get(target, key) {
    if (key === ${JSON.stringify(phase)}) return async () => {
      if (key === "writeFile") await target.writeFile("{");
      throw Object.assign(new Error("Injected undo preview persistence failure"), { code: "EIO" });
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  }});
}}));
`);
    const failed = Bun.spawnSync([process.execPath, "--preload", script, entry, ...args], { cwd: s.root,
      env: { ...process.env, HOME: join(s.root, "home"), GENTLESMITH_HOME: s.runtime, PATH: "" }, stdout: "pipe", stderr: "pipe" });
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr.toString()).toContain("Injected undo preview persistence failure");
    expect(await readdir(cache)).toEqual([]);
    expect(await Promise.all(paths.map(path => readFile(path)))).toEqual(before);
    const retry = report(s.preview());
    expect(retry.status).toBe("preview");
    expect(report(s.preview()).undoHash).toBe(retry.undoHash);
    expect(await Promise.all(paths.map(path => readFile(path)))).toEqual(before);
    expect(report(s.apply(retry.undoHash)).status).toBe("undone");
  } finally { await dispose(s); }
});
