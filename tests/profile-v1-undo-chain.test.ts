import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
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
  const completed = (hash: string) => join(runtime, "transactions", "profile-v1", "completed", `codex-${hash}`);
  return { root, runtime, destination, target, targetBefore, destinationBefore, afterA, a, b, run, apply, bundle, completed, undoPreview, undo };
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

test("corrupt completed evidence that provably follows another record does not block the undo chain", async () => {
  const s = await fixture();
  try {
    const unrelated = "f".repeat(64);
    const dir = s.completed(unrelated);
    await mkdir(dir);
    await writeFile(join(dir, "journal.json"), JSON.stringify({ targetName: "codex", previewHash: unrelated, registrationBeforeSha256: "0".repeat(64) }));
    await writeFile(join(dir, "journal.sha256"), "tampered\n");
    expect(s.undo(s.b).warnings).toEqual([]);
    const preview = s.undo(s.a);
    expect(preview.undoneSince.map((entry: { transaction: string }) => entry.transaction)).toEqual([s.b]);
    expect(preview.warnings.join("\n")).toContain(dir);
    expect(sha256(await readFile(s.destination))).toBe(sha256(s.destinationBefore));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("an unreadable completed journal refuses while the chain needs a step, since its record is unknown", async () => {
  const s = await fixture();
  try {
    const unknown = "f".repeat(64);
    await mkdir(s.completed(unknown));
    await writeFile(join(s.completed(unknown), "journal.json"), "{not json");
    s.undo(s.b);
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain(s.completed(s.b));
    expect(message).toContain(s.completed(unknown));
    expect(await readFile(s.destination)).toEqual(s.afterA.destination);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a tampered twin of a verified successor refuses as ambiguous and names both directories", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const twin = "e".repeat(64);
    await cp(s.completed(s.b), s.completed(twin), { recursive: true });
    const journal = JSON.parse((await readFile(join(s.completed(twin), "journal.json"))).toString());
    await writeFile(join(s.completed(twin), "journal.json"), JSON.stringify({ ...journal, previewHash: twin }));
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain(s.completed(s.b));
    expect(message).toContain(s.completed(twin));
    expect(await readFile(s.target)).toEqual(s.afterA.target);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a completed directory without journal.json but with other evidence refuses; an empty one is ignored", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const empty = "d".repeat(64), partial = "c".repeat(64);
    await mkdir(s.completed(empty));
    const clean = ok(s.undoPreview(s.a));
    expect(clean.warnings).toEqual([]);
    await mkdir(s.completed(partial));
    await writeFile(join(s.completed(partial), "applied.json"), "{}");
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain(s.completed(partial));
    expect(message).not.toContain(s.completed(empty));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a replayed undo refuses when the receipt of a transaction it undid in between is tampered", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const preview = s.undo(s.a);
    const receipt = join(s.completed(s.b), "undo.applied.json");
    await writeFile(receipt, Buffer.concat([await readFile(receipt), Buffer.from(" ")]));
    const message = refused(s.run(["v1", "undo", "codex", "--transaction", s.a, "--apply", "--expect-undo-sha", preview.undoHash, "--json"]));
    expect(message).toContain(receipt);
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

const sealed = (payload: unknown) => JSON.stringify({ payload, sha256: sha256(JSON.stringify(payload)) }) + "\n";
const transactions = (preview: { undoneSince: { transaction: string }[] }) => preview.undoneSince.map(entry => entry.transaction);

test("three nested undos C, B, A propagate undoneSince in order", async () => {
  const s = await fixture();
  try {
    const afterB = { destination: await readFile(s.destination), target: await readFile(s.target) };
    const c = s.apply(await s.bundle(s.root, "gamma", "Rule C\n"));
    expect(refused(s.undoPreview(s.a))).toContain(`gentlesmith v1 undo codex --transaction ${c}`);
    expect(refused(s.undoPreview(s.b))).toContain(c);
    expect(transactions(s.undo(c))).toEqual([]);
    expect(await readFile(s.destination)).toEqual(afterB.destination);
    expect(transactions(s.undo(s.b))).toEqual([c]);
    expect(await readFile(s.target)).toEqual(s.afterA.target);
    expect(transactions(s.undo(s.a))).toEqual([c, s.b]);
    expect(sha256(await readFile(s.destination))).toBe(sha256(s.destinationBefore));
    expect(sha256(await readFile(s.target))).toBe(sha256(s.targetBefore));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a nested undo receipt on the chain is verified, not trusted from the successor's preview", async () => {
  const s = await fixture();
  try {
    const c = s.apply(await s.bundle(s.root, "gamma", "Rule C\n"));
    s.undo(c);
    s.undo(s.b);
    const receipt = join(s.completed(c), "undo.applied.json");
    await writeFile(receipt, Buffer.concat([await readFile(receipt), Buffer.from(" ")]));
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain(c);
    expect(sha256(await readFile(s.target))).toBe(sha256(s.afterA.target));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a later undo that started but never finished refuses with an incomplete-undo message", async () => {
  const s = await fixture();
  try {
    const preview = ok(s.undoPreview(s.b));
    await writeFile(join(s.completed(s.b), "undo.started"), sealed({ version: 1, transactionHash: s.b, undoHash: preview.undoHash }));
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain(`later transaction ${s.b} on target codex has an undo that started but never finished`);
    expect(message).toContain(s.completed(s.b));
    expect(message).not.toContain("still applied");
    expect(await readFile(s.target)).not.toEqual(s.afterA.target);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("two transactions following the same registration record refuse as ambiguous", async () => {
  const s = await fixture();
  try {
    s.undo(s.b);
    const twin = "e".repeat(64);
    await cp(s.completed(s.b), s.completed(twin), { recursive: true });
    const journal = JSON.parse((await readFile(join(s.completed(twin), "journal.json"))).toString());
    const bytes = JSON.stringify({ ...journal, previewHash: twin });
    await writeFile(join(s.completed(twin), "journal.json"), bytes);
    await writeFile(join(s.completed(twin), "journal.sha256"), sha256(bytes) + "\n");
    const message = refused(s.undoPreview(s.a));
    expect(message).toContain("all followed the same registration record");
    expect(message).toContain(s.b);
    expect(message).toContain(twin);
    expect(await readFile(s.target)).toEqual(s.afterA.target);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});
