import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, rename, realpath, writeFile, symlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyProfileMigration, rollbackProfileMigration } from "../src/application/profile-migration";
import { createTargetDefinition, readTargetRegistration } from "../src/application/target-registration";

async function fixture(registered = true) {
  const root = await mkdtemp(join(tmpdir(), "coach-authority-"));
  const homeDir = join(root, "home"), runtimeHome = join(root, "runtime"), draftDir = join(root, "draft");
  const source = join(homeDir, ".codex", "AGENTS.md"), targetPath = join(runtimeHome, "targets", "codex.yaml");
  await mkdir(join(source, ".."), { recursive: true });
  await mkdir(join(runtimeHome, "targets"), { recursive: true });
  await mkdir(draftDir);
  const foreign = "Foreign prefix.\r\nKeep exactly.\r\n";
  await writeFile(source, foreign);
  const target = Buffer.from(`agent: codex\r\nprofile: old # binding comment\r\ndestination: ${source}\r\nmode: managed-block\r\nenabled: true\r\ncustom: keep # adjacent\r\n`);
  if (registered) await createTargetDefinition(runtimeHome, "codex", target);
  else await writeFile(targetPath, target);
  await writeFile(join(draftDir, "gentlesmith.profile.yaml"), "schemaVersion: 1\nname: sample\nartifacts: []\ntargets:\n  codex:\n    adapter: markdown-managed-block\n");
  await writeFile(join(draftDir, "draft-review.json"), '{"draftSource":"assessment-synthesis","migrationPreviews":[]}');
  await mkdir(join(draftDir, "previews"));
  await writeFile(join(draftDir, "previews", "codex.md"), "");
  const input = { draftDir, target: "codex", runtimeHome, homeDir,
    gentleAiVersionObserver: async () => ({ status: "absent" } as const),
    loadInstalledTarget: async () => ({ name: "codex", path: targetPath, agent: "codex", profile: "old", destination: source, mode: "managed-block", enabled: true }) };
  return { root, input, source, targetPath, target, foreign };
}

describe("coach exact-resource authority", () => {
  test("requires registration instead of trusting arbitrary runtime YAML", async () => {
    const f = await fixture(false);
    try { await expect(applyProfileMigration({ ...f.input, apply: false })).rejects.toThrow(/target adopt/); }
    finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test("binds full reviewed intent and changes only exact profile scalar; rollback restores both", async () => {
    const f = await fixture();
    try {
      const p = await applyProfileMigration({ ...f.input, apply: false });
      expect((p as any).operationSha256).toMatch(/^[a-f0-9]{64}$/);
      const apply = { ...f.input, apply: true, expectedPreviewSha: p.previewSha256, expectedOperationSha: (p as any).operationSha256 };
      const a = await applyProfileMigration(apply);
      const updated = await readFile(f.targetPath, "utf8");
      expect(updated).toBe(f.target.toString().replace("old #", `${JSON.stringify(await realpath(join(f.input.draftDir, "gentlesmith.profile.yaml")))} #`));
      expect(await readFile(f.source, "utf8")).toContain(f.foreign);
      expect(await readTargetRegistration(f.input.runtimeHome, "codex")).not.toBeNull();
      expect(await applyProfileMigration(apply)).toMatchObject({ changed: false, applied: false });
      await rollbackProfileMigration({ runtimeHome: f.input.runtimeHome, homeDir: f.input.homeDir, transactionId: a.transactionId!, apply: true });
      expect(await readFile(f.targetPath)).toEqual(f.target);
      expect(await readFile(f.source, "utf8")).toBe(f.foreign);
      expect(await readTargetRegistration(f.input.runtimeHome, "codex")).not.toBeNull();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test("blocks same-byte inode drift after preview", async () => {
    const f = await fixture();
    try {
      const p = await applyProfileMigration({ ...f.input, apply: false });
      await rename(f.source, `${f.source}.old`); await writeFile(f.source, f.foreign);
      await expect(applyProfileMigration({ ...f.input, apply: true, expectedPreviewSha: p.previewSha256, expectedOperationSha: (p as any).operationSha256 } as any)).rejects.toThrow(/drift|reviewed|preview/);
      expect(await readFile(f.targetPath)).toEqual(f.target);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test("retires precomputed replacement at the callable boundary", async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.input.draftDir, "draft-review.json"), JSON.stringify({ migrationPreviews: [{ target: "codex", sourcePath: f.source, sourceSha256: new Bun.CryptoHasher("sha256").update(f.foreign).digest("hex") }] }));
      await mkdir(join(f.input.draftDir, "migration-previews"));
      await writeFile(join(f.input.draftDir, "migration-previews", "codex.md"), "<!-- gentlesmith-migration-preview target=codex -->\nReplacement\n");
      await expect(applyProfileMigration({ ...f.input, apply: true })).rejects.toThrow(/precomputed.*retired/i);
      expect(await readFile(f.source, "utf8")).toBe(f.foreign);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test("composes separately confirmed H2 deletion then own splice and refuses confirmation replay drift", async () => {
    const f = await fixture();
    try {
      await writeFile(f.source, "## Persona\nDelete exactly.\n## Rules\nKeep.\n");
      const input = { ...f.input, retireSections: ["Persona"] };
      const p = await applyProfileMigration({ ...input, apply: false });
      const a = { ...input, apply: true, expectedPreviewSha: p.previewSha256, expectedOperationSha: p.operationSha256,
        expectedSourceSha: p.sourceSha256, expectedRetirementSha: p.retirementSha256 };
      await expect(applyProfileMigration({ ...a, expectedRetirementSha: "0".repeat(64) })).rejects.toThrow(/retirement SHA/);
      await applyProfileMigration(a);
      expect(await readFile(f.source, "utf8")).not.toContain("Delete exactly.");
      expect(await readFile(f.source, "utf8")).toContain("## Rules\nKeep.\n");
      await expect(applyProfileMigration({ ...a, expectedRetirementSha: "0".repeat(64) })).rejects.toThrow(/receipt selection/);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test("rejects persisted preview tampering and stale registration", async () => {
    const f = await fixture();
    try {
      const p = await applyProfileMigration({ ...f.input, apply: false });
      const path = join(f.input.runtimeHome, "previews", "profile-v1", `codex-${p.operationSha256}.json`);
      await writeFile(path, "{}\n");
      await expect(applyProfileMigration({ ...f.input, apply: true, expectedPreviewSha: p.previewSha256, expectedOperationSha: p.operationSha256 })).rejects.toThrow(/persisted|Persisted/);
      await writeFile(f.targetPath, f.target.toString().replace("custom: keep", "custom: drift"));
      await expect(applyProfileMigration({ ...f.input, apply: false })).rejects.toThrow(/target adopt/);
      expect(await readFile(f.source, "utf8")).toBe(f.foreign);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test("refuses manager evidence drift after binding and compensates only its controlled target", async () => {
    const f = await fixture();
    try {
      const original = Buffer.from("## Persona\nDelete exactly.\n## Rules\nKeep.\n");
      await writeFile(f.source, original);
      const flags = ["coach", "migrate", "--from", f.input.draftDir, "--target", "codex", "--retire-section", "Persona"];
      const env = { ...process.env, HOME: f.input.homeDir, GENTLESMITH_HOME: f.input.runtimeHome, PATH: "" };
      const command = [process.execPath, "run", join(import.meta.dir, "..", "bin", "distribute.ts")];
      const preview = Bun.spawnSync({ cmd: [...command, ...flags], env, stdout: "pipe", stderr: "pipe" });
      expect([preview.exitCode, preview.stderr.toString()]).toEqual([0, ""]);
      const text = preview.stdout.toString();
      const sha = (label: string) => text.match(new RegExp(`${label}: ([a-f0-9]{64})`))![1]!;
      const child = Bun.spawn({ cmd: [...command, ...flags, "--apply",
        "--expect-preview-sha", sha("Preview SHA-256"), "--expect-operation-sha", sha("Operation SHA-256"),
        "--expect-source-sha", sha("Source SHA-256"), "--confirm-retirement-sha", sha("Selected retirement SHA-256")],
        env: { ...env, GENTLESMITH_V1_TEST_PAUSE_AFTER_TARGET_WRITE_MS: "600" }, stdout: "pipe", stderr: "pipe" });
      const tx = join(f.input.runtimeHome, "transactions", "profile-v1", "codex");
      for (let attempt = 0; attempt < 200; attempt++) {
        if (await Bun.file(join(tx, "target.written")).exists()) break;
        await Bun.sleep(10);
      }
      expect(await Bun.file(join(tx, "target.written")).exists()).toBe(true);
      const controlled = await readTargetRegistration(f.input.runtimeHome, "codex");
      expect(await readFile(f.targetPath)).not.toEqual(f.target);
      const managerPath = join(f.input.homeDir, ".gentle-ai", "state.json");
      const managerBytes = Buffer.from('{"installed_agents":["codex"],"persona":"neutral"}');
      await mkdir(join(managerPath, ".."), { recursive: true });
      await writeFile(managerPath, managerBytes);
      expect(await child.exited).not.toBe(0);
      expect(await readFile(f.source)).toEqual(original);
      expect(await readFile(f.targetPath)).toEqual(f.target);
      const restored = await readTargetRegistration(f.input.runtimeHome, "codex");
      expect(restored).not.toBeNull();
      expect(restored!.resource.ino).not.toBe(controlled!.resource.ino);
      expect(await readFile(managerPath)).toEqual(managerBytes);
      expect(await Bun.file(join(tx, "journal.json")).exists()).toBe(false);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test("blocks canonical manifest alias and hardlink input overlap", async () => {
    for (const hardlink of [false, true]) {
      const f = await fixture();
      try {
        const manifest = join(f.input.draftDir, "gentlesmith.profile.yaml");
        await rm(f.source);
        if (hardlink) await link(manifest, f.source);
        else { await rm(join(f.input.homeDir, ".codex"), { recursive: true }); await symlink(f.input.draftDir, join(f.input.homeDir, ".codex")); await rename(manifest, join(f.input.draftDir, "AGENTS.md")); await link(join(f.input.draftDir, "AGENTS.md"), manifest); }
        await expect(applyProfileMigration({ ...f.input, apply: false })).rejects.toThrow();
        expect(await readFile(f.targetPath)).toEqual(f.target);
      } finally { await rm(f.root, { recursive: true, force: true }); }
    }
  });
  test("refuses rollback after same-byte destination replacement", async () => {
    const f = await fixture();
    try {
      const p = await applyProfileMigration({ ...f.input, apply: false });
      const a = await applyProfileMigration({ ...f.input, apply: true, expectedPreviewSha: p.previewSha256, expectedOperationSha: p.operationSha256 });
      const applied = await readFile(f.source);
      await rename(f.source, `${f.source}.old`); await writeFile(f.source, applied);
      const binding = await readFile(f.targetPath);
      await expect(rollbackProfileMigration({ runtimeHome: f.input.runtimeHome, homeDir: f.input.homeDir, transactionId: a.transactionId!, apply: true })).rejects.toThrow(/drift/);
      expect(await readFile(f.targetPath)).toEqual(binding);
      expect(await readFile(f.source)).toEqual(applied);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("public coach preserves opaque bytes with BOM, Unicode, CRLF and existing marker offsets through replay and rollback", async () => {
    const f = await fixture();
    try {
      const prefix = Buffer.concat([Buffer.from("\uFEFFCompass 🧭 café\r\n"), Buffer.from([0x80]), Buffer.from("\r\n")]);
      const selected = Buffer.concat([Buffer.from("## Persona\r\nDelete only these bytes: "), Buffer.from([0xff]), Buffer.from("\r\n")]);
      const ownBefore = Buffer.from("<!-- gentle-ai-overlay:gentlesmith -->\r\nOld own content.\r\n<!-- /gentle-ai-overlay:gentlesmith -->");
      const suffix = Buffer.concat([Buffer.from("## Memory\r\nKeep 漢字.\r\n"), Buffer.from([0x81]), Buffer.from("\r\n")]);
      const original = Buffer.concat([prefix, ownBefore, Buffer.from("\r\n"), selected, suffix]);
      await writeFile(f.source, original);
      const cli = (...args: string[]) => Bun.spawnSync({
        cmd: [process.execPath, "run", join(import.meta.dir, "..", "bin", "distribute.ts"), "coach", ...args],
        env: { ...process.env, HOME: f.input.homeDir, GENTLESMITH_HOME: f.input.runtimeHome, PATH: "" }, stdout: "pipe", stderr: "pipe",
      });
      const flags = ["migrate", "--from", f.input.draftDir, "--target", "codex", "--retire-section", "Persona"];
      const preview = cli(...flags);
      expect([preview.exitCode, preview.stderr.toString()]).toEqual([0, ""]);
      const text = preview.stdout.toString();
      expect(text).toContain(`Exact deleted bytes (base64): ${selected.toString("base64")}`);
      expect(text).toContain("Final migration preview (base64; exact bytes are in the preview file)");
      expect(text).not.toContain("�");
      const sha = (label: string) => { const value = text.match(new RegExp(`${label}: ([a-f0-9]{64})`))?.[1]; expect(value).toBeTruthy(); return value!; };
      const confirmed = [...flags, "--apply", "--expect-preview-sha", sha("Preview SHA-256"),
        "--expect-operation-sha", sha("Operation SHA-256"), "--expect-source-sha", sha("Source SHA-256"),
        "--confirm-retirement-sha", sha("Selected retirement SHA-256")];
      const reviewed = await readFile(join(f.input.draftDir, "migration-previews", "codex.md"));
      const applied = cli(...confirmed);
      expect([applied.exitCode, applied.stderr.toString()]).toEqual([0, ""]);
      expect(await readFile(f.source)).toEqual(reviewed);
      expect(reviewed.subarray(0, prefix.length)).toEqual(prefix);
      expect(reviewed.subarray(reviewed.length - suffix.length)).toEqual(suffix);
      expect(reviewed.includes(ownBefore)).toBe(false);
      expect(reviewed.includes(selected)).toBe(false);
      const backupPath = applied.stdout.toString().match(/Backup: (.+)/)?.[1]!;
      const transaction = applied.stdout.toString().match(/Transaction: (.+)/)?.[1]!;
      expect(await readFile(backupPath)).toEqual(original);
      const replay = cli(...confirmed);
      expect([replay.exitCode, replay.stderr.toString()]).toEqual([0, ""]);
      expect(replay.stdout.toString()).toContain("No migration changes for codex");
      const undoPreview = cli("rollback", "--transaction", transaction);
      expect([undoPreview.exitCode, undoPreview.stderr.toString()]).toEqual([0, ""]);
      expect(await readFile(f.source)).toEqual(reviewed);
      const undo = cli("rollback", "--transaction", transaction, "--apply");
      expect([undo.exitCode, undo.stderr.toString()]).toEqual([0, ""]);
      expect(await readFile(f.source)).toEqual(original);
      expect(await readFile(f.targetPath)).toEqual(f.target);
      expect(await readTargetRegistration(f.input.runtimeHome, "codex")).not.toBeNull();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("refuses orphaned-region retirement before planning and no longer advertises it", async () => {
    const f = await fixture();
    try {
      const original = Buffer.from("## Persona\nDelete exactly.\n## Rules\n<!-- gentle-ai:persona -->\nForeign.\n<!-- /gentle-ai:persona -->\n");
      await writeFile(f.source, original);
      const cli = (...args: string[]) => Bun.spawnSync({
        cmd: [process.execPath, "run", join(import.meta.dir, "..", "bin", "distribute.ts"), ...args],
        env: { ...process.env, HOME: f.input.homeDir, GENTLESMITH_HOME: f.input.runtimeHome, PATH: "" }, stdout: "pipe", stderr: "pipe",
      });
      const base = ["coach", "migrate", "--from", f.input.draftDir, "--target", "codex"];
      for (const extra of [["--retire-orphaned-region", "gentle-ai:persona"], ["--retire-orphaned-region", "gentle-ai:persona", "--apply"]]) {
        const refused = cli(...base, ...extra);
        expect(refused.exitCode).not.toBe(0);
        expect(refused.stderr.toString()).toContain(
          "--retire-orphaned-region is unavailable until a gentle-ai binary has been audited for persona retirement",
        );
        expect(await readFile(f.source)).toEqual(original);
        expect(await readFile(f.targetPath)).toEqual(f.target);
        expect(await Bun.file(join(f.input.draftDir, "migration-previews", "codex.md")).exists()).toBe(false);
      }

      const preview = cli(...base, "--retire-section", "Persona");
      expect([preview.exitCode, preview.stderr.toString()]).toEqual([0, ""]);
      expect(preview.stdout.toString()).toContain("Apply after review:");
      expect(preview.stdout.toString()).not.toContain("--retire-orphaned-region");
      expect(preview.stdout.toString()).not.toContain("--expect-persona-proof-sha");
      const help = cli("--help");
      expect(help.exitCode).toBe(0);
      expect(help.stdout.toString()).toContain("coach migrate");
      expect(help.stdout.toString()).not.toContain("--retire-orphaned-region");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

});
