import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTargetDefinition, readTargetRegistration } from "../src/application/target-registration";

const repo = join(import.meta.dir, "..");
const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

async function bundle(root: string, name: string, rule: string) {
  const dir = join(root, name);
  await mkdir(dir);
  await writeFile(join(dir, "rule.md"), `---\nname: ${name}\ntype: rule\ndescription: Rule ${name}.\n---\n${rule}`);
  const profile = join(dir, "gentlesmith.profile.yaml");
  await writeFile(profile, `schemaVersion: 1\nname: ${name}\nartifacts:\n  - ref: rule.md\ntargets:\n  codex:\n    adapter: markdown-managed-block\n`);
  return profile;
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v1-undo-chain-")));
  const runtime = join(root, "runtime"), home = join(root, "home");
  const destination = join(home, ".codex", "AGENTS.md"), target = join(runtime, "targets", "codex.yaml");
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(join(runtime, "targets"), { recursive: true });
  const targetBefore = Buffer.from(["agent: codex", "profile: old", `destination: ${JSON.stringify(destination)}`,
    "mode: managed-block", "enabled: true", ""].join("\n"));
  await createTargetDefinition(runtime, "codex", targetBefore);
  const destinationBefore = Buffer.from("Human notes.\n");
  await writeFile(destination, destinationBefore);
  await chmod(destination, 0o600);
  const env = { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, PATH: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  const run = (args: string[]) => Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), ...args],
    cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const apply = (profile: string) => {
    const preview = ok(run(["v1", "preview", "--profile", profile, "--target", "codex", "--json"]));
    expect(preview.conflicts).toEqual([]);
    expect(ok(run(["v1", "apply", "--profile", profile, "--target", "codex", "--preview-hash", preview.previewHash, "--apply", "--json"])).status).toBe("applied");
    return preview.previewHash as string;
  };
  const undoPreview = (hash: string) => run(["v1", "undo", "codex", "--transaction", hash, "--json"]);
  const undo = (hash: string) => {
    const preview = ok(undoPreview(hash));
    const applied = ok(run(["v1", "undo", "codex", "--transaction", hash, "--apply", "--expect-undo-sha", preview.undoHash, "--json"]));
    expect(applied.status).toBe("undone");
    return preview;
  };
  const a = apply(await bundle(root, "alpha", "Rule A\n"));
  const afterA = { destination: await readFile(destination), target: await readFile(target) };
  const b = apply(await bundle(root, "beta", "Rule B\n"));
  return { root, runtime, destination, target, targetBefore, destinationBefore, afterA, a, b, run, undoPreview, undo };
}

function ok(result: { exitCode: number; stderr: Uint8Array; stdout: Uint8Array }) {
  expect([result.exitCode, Buffer.from(result.stderr).toString()]).toEqual([0, ""]);
  return JSON.parse(Buffer.from(result.stdout).toString());
}
function refused(result: { exitCode: number; stderr: Uint8Array }) {
  expect(result.exitCode).not.toBe(0);
  return Buffer.from(result.stderr).toString();
}

test("undo B then undo A restores the original target and destination bytes", async () => {
  const s = await fixture();
  try {
    expect(s.undo(s.b).undoneSince).toEqual([]);
    expect(await readFile(s.destination)).toEqual(s.afterA.destination);
    expect(await readFile(s.target)).toEqual(s.afterA.target);
    const preview = s.undo(s.a);
    expect(preview.undoneSince.map((entry: { transaction: string }) => entry.transaction)).toEqual([s.b]);
    expect(Number.isNaN(Date.parse(preview.undoneSince[0].undoneAt))).toBe(false);
    expect(sha256(await readFile(s.destination))).toBe(sha256(s.destinationBefore));
    expect(sha256(await readFile(s.target))).toBe(sha256(s.targetBefore));
    expect((await readTargetRegistration(s.runtime, "codex"))!.resource.sha256).toBe(sha256(s.targetBefore));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("human undo preview warns which later transactions were undone in between", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const human = s.run(["v1", "undo", "codex", "--transaction", s.a]);
    expect([human.exitCode, human.stderr.toString()]).toEqual([0, ""]);
    expect(human.stdout.toString()).toContain(`Warning: later transaction ${s.b} was undone`);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("undo A while B is still applied refuses and names B", async () => {
  const s = await fixture();
  try {
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain(s.b);
    expect(message).toContain("undo");
    expect(message).not.toContain("source drift");
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a foreign one-byte destination edit after undo B refuses undo A and names the destination", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const edited = Buffer.concat([await readFile(s.destination), Buffer.from("x")]);
    await writeFile(s.destination, edited);
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain(s.destination);
    expect(message).toContain("outside Gentlesmith");
    expect(await readFile(s.destination)).toEqual(edited);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a foreign target definition edit after undo B refuses undo A and names the target", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const edited = Buffer.concat([await readFile(s.target), Buffer.from("# foreign\n")]);
    await writeFile(s.target, edited);
    expect(refused(s.undoPreview(s.a))).toContain(`${s.target} no longer holds the bytes`);
    expect(await readFile(s.target)).toEqual(edited);
    expect(await readFile(s.destination)).toEqual(s.afterA.destination);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a foreign registration record edit after undo B refuses undo A", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const record = join(await realpath(s.runtime), ".target-authority", "records", "codex.json");
    await writeFile(record, Buffer.concat([await readFile(record), Buffer.from(" ")]));
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain(`registration record ${record}`);
    expect(message).toContain("outside Gentlesmith");
    expect(await readFile(s.destination)).toEqual(s.afterA.destination);
    expect(await readFile(s.target)).toEqual(s.afterA.target);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("an undo preview of A pinned before B was undone cannot be applied afterwards", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const preview = ok(s.undoPreview(s.a));
    const record = join(await realpath(s.runtime), ".target-authority", "records", "codex.json");
    await writeFile(record, Buffer.concat([await readFile(record), Buffer.from(" ")]));
    refused(s.run(["v1", "undo", "codex", "--transaction", s.a, "--apply", "--expect-undo-sha", preview.undoHash, "--json"]));
    expect(await readFile(s.destination)).toEqual(s.afterA.destination);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("editing or deleting profile sources does not block undo", async () => {
  const s = await fixture();
  try {
    const beta = join(s.root, "beta", "gentlesmith.profile.yaml");
    await writeFile(beta, Buffer.concat([await readFile(beta), Buffer.from("# edited\n")]));
    s.undo(s.b);
    const preview = ok(s.undoPreview(s.a));
    await writeFile(join(s.root, "alpha", "rule.md"), "Rule A edited\n");
    await rm(join(s.root, "alpha", "gentlesmith.profile.yaml"));
    const applied = ok(s.run(["v1", "undo", "codex", "--transaction", s.a, "--apply", "--expect-undo-sha", preview.undoHash, "--json"]));
    expect(applied.status).toBe("undone");
    expect(sha256(await readFile(s.destination))).toBe(sha256(s.destinationBefore));
    expect(sha256(await readFile(s.target))).toBe(sha256(s.targetBefore));
    const replay = ok(s.run(["v1", "undo", "codex", "--transaction", s.a, "--apply", "--expect-undo-sha", preview.undoHash, "--json"]));
    expect(replay.status).toBe("unchanged");
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a legacy receipt without undoneAt keeps the undo hash stable when its mtime changes", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const receiptPath = join(s.runtime, "transactions", "profile-v1", "completed", `codex-${s.b}`, "undo.applied.json");
    const { undoneAt, ...legacy } = JSON.parse((await readFile(receiptPath)).toString()).payload;
    expect(typeof undoneAt).toBe("string");
    await writeFile(receiptPath, JSON.stringify({ payload: legacy, sha256: sha256(JSON.stringify(legacy)) }) + "\n");
    const preview = ok(s.undoPreview(s.a));
    expect(preview.undoneSince.map((entry: { transaction: string }) => entry.transaction)).toEqual([s.b]);
    expect(Number.isNaN(Date.parse(preview.undoneSince[0].undoneAt))).toBe(false);
    await utimes(receiptPath, new Date(), new Date(Date.now() + 60_000));
    const applied = ok(s.run(["v1", "undo", "codex", "--transaction", s.a, "--apply", "--expect-undo-sha", preview.undoHash, "--json"]));
    expect(applied.status).toBe("undone");
    expect(applied.undoneSince.map((entry: { transaction: string }) => entry.transaction)).toEqual([s.b]);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("corrupt unrelated completed transaction evidence does not block the undo chain", async () => {
  const s = await fixture();
  try {
    const unrelated = "f".repeat(64);
    const dir = join(s.runtime, "transactions", "profile-v1", "completed", `codex-${unrelated}`);
    await mkdir(dir);
    await writeFile(join(dir, "journal.json"), "{not json");
    expect(s.undo(s.b).warnings).toEqual([]);
    const preview = s.undo(s.a);
    expect(preview.undoneSince.map((entry: { transaction: string }) => entry.transaction)).toEqual([s.b]);
    expect(preview.warnings.join("\n")).toContain(dir);
    expect(sha256(await readFile(s.destination))).toBe(sha256(s.destinationBefore));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("corrupt evidence of a transaction on the undo chain still refuses", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const journal = join(s.runtime, "transactions", "profile-v1", "completed", `codex-${s.b}`, "journal.json");
    await writeFile(journal, Buffer.concat([await readFile(journal), Buffer.from(" ")]));
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain(`${s.b} at `);
    expect(message).toContain("unreadable or tampered");
    expect(await readFile(s.destination)).toEqual(s.afterA.destination);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});
