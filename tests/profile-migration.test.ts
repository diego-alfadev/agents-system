import { describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyProfileMigration,
  rollbackProfileMigration,
} from "../src/application/profile-migration";

describe("profile migration transactions", () => {
  test("previews, applies, and rolls back one target with durable verification", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-migration-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(homeDir, ".gentlesmith");
    const draftDir = join(root, "draft");
    const sourcePath = join(homeDir, ".codex", "AGENTS.md");
    const original = "## Personality\n\nOld persona.\n";
    const migrated = "<!-- gentlesmith-migration-preview target=codex -->\nNew Jarvis.\n";

    try {
      await mkdir(join(homeDir, ".codex"), { recursive: true });
      await mkdir(join(draftDir, "migration-previews"), { recursive: true });
      await Bun.write(sourcePath, original);
      await Bun.write(join(draftDir, "migration-previews", "codex.md"), migrated);
      await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
        migrationPreviews: [{
          target: "codex",
          sourcePath,
          sourceSha256: sha256(original),
          strategy: "section-aware-persona",
        }],
      }));

      const preview = await applyProfileMigration({
        draftDir,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: false,
      });
      expect(preview.applied).toBe(false);
      expect(preview.transactionId).toBeUndefined();
      expect(await readFile(sourcePath, "utf8")).toBe(original);

      const applied = await applyProfileMigration({
        draftDir,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: true,
      });
      expect(applied.applied).toBe(true);
      expect(applied.transactionId).toBeTruthy();
      expect(await readFile(sourcePath, "utf8")).toBe(migrated);
      expect(await readFile(applied.backupPath!, "utf8")).toBe(original);

      const rollbackPreview = await rollbackProfileMigration({
        transactionId: applied.transactionId!,
        runtimeHome,
        homeDir,
        apply: false,
      });
      expect(rollbackPreview.rolledBack).toBe(false);
      expect(await readFile(sourcePath, "utf8")).toBe(migrated);

      const rolledBack = await rollbackProfileMigration({
        transactionId: applied.transactionId!,
        runtimeHome,
        homeDir,
        apply: true,
      });
      expect(rolledBack.rolledBack).toBe(true);
      expect(await readFile(sourcePath, "utf8")).toBe(original);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refuses stale sources and refuses rollback over later user changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-migration-stale-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(homeDir, ".gentlesmith");
    const draftDir = join(root, "draft");
    const sourcePath = join(homeDir, ".codex", "AGENTS.md");
    const original = "Old persona.\n";
    const migrated = "<!-- gentlesmith-migration-preview target=codex -->\nNew Jarvis.\n";

    try {
      await mkdir(join(homeDir, ".codex"), { recursive: true });
      await mkdir(join(draftDir, "migration-previews"), { recursive: true });
      await Bun.write(sourcePath, original);
      await Bun.write(join(draftDir, "migration-previews", "codex.md"), migrated);
      await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
        migrationPreviews: [{
          target: "codex",
          sourcePath,
          sourceSha256: sha256(original),
          strategy: "section-aware-persona",
        }],
      }));

      await Bun.write(sourcePath, "Changed after assessment.\n");
      await expect(applyProfileMigration({
        draftDir,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: true,
      })).rejects.toThrow("changed since the draft was created");

      await Bun.write(sourcePath, original);
      const applied = await applyProfileMigration({
        draftDir,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: true,
      });
      await Bun.write(sourcePath, "User changed the migrated file.\n");
      await expect(rollbackProfileMigration({
        transactionId: applied.transactionId!,
        runtimeHome,
        homeDir,
        apply: true,
      })).rejects.toThrow("changed since this migration was applied");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("exposes preview-first migrate and rollback commands through coach", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-migration-cli-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(homeDir, ".gentlesmith");
    const draftDir = join(root, "draft");
    const sourcePath = join(homeDir, ".codex", "AGENTS.md");
    const original = "Old persona.\n";
    const migrated = "<!-- gentlesmith-migration-preview target=codex -->\nNew Jarvis.\n";
    const cli = join(import.meta.dir, "..", "bin", "distribute.ts");

    try {
      await mkdir(join(homeDir, ".codex"), { recursive: true });
      await mkdir(join(draftDir, "migration-previews"), { recursive: true });
      await Bun.write(sourcePath, original);
      await Bun.write(join(draftDir, "migration-previews", "codex.md"), migrated);
      await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
        migrationPreviews: [{
          target: "codex",
          sourcePath,
          sourceSha256: sha256(original),
          strategy: "section-aware-persona",
        }],
      }));
      const env = {
        ...process.env,
        HOME: homeDir,
        GENTLESMITH_HOME: runtimeHome,
      };

      const preview = Bun.spawnSync({
        cmd: ["bun", "run", cli, "coach", "migrate", "--from", draftDir, "--target", "codex"],
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(preview.exitCode).toBe(0);
      expect(preview.stdout.toString()).toContain("Migration preview");
      expect(await readFile(sourcePath, "utf8")).toBe(original);

      const apply = Bun.spawnSync({
        cmd: [
          "bun", "run", cli, "coach", "migrate",
          "--from", draftDir, "--target", "codex", "--apply",
        ],
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(apply.exitCode).toBe(0);
      expect(await readFile(sourcePath, "utf8")).toBe(migrated);
      const transactionId = apply.stdout.toString().match(/Transaction: (\S+)/)?.[1];
      expect(transactionId).toBeTruthy();

      const rollback = Bun.spawnSync({
        cmd: [
          "bun", "run", cli, "coach", "rollback",
          "--transaction", transactionId!, "--apply",
        ],
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(rollback.exitCode).toBe(0);
      expect(rollback.stdout.toString()).toContain("Rollback applied");
      expect(await readFile(sourcePath, "utf8")).toBe(original);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refuses live paths outside home and previews that escape the draft", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-migration-paths-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(homeDir, ".gentlesmith");
    const draftDir = join(root, "draft");
    const outsideSource = join(root, "outside.md");
    const outsidePreview = join(root, "outside-preview.md");
    const original = "Old persona.\n";

    try {
      await mkdir(homeDir, { recursive: true });
      await mkdir(join(draftDir, "migration-previews"), { recursive: true });
      await Bun.write(outsideSource, original);
      await Bun.write(
        outsidePreview,
        "<!-- gentlesmith-migration-preview target=codex -->\nNew Jarvis.\n",
      );
      await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
        migrationPreviews: [{
          target: "codex",
          sourcePath: outsideSource,
          sourceSha256: sha256(original),
          strategy: "section-aware-persona",
        }],
      }));
      await expect(applyProfileMigration({
        draftDir,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: false,
      })).rejects.toThrow("live instruction path must remain inside");

      const unrelatedPath = join(homeDir, ".ssh", "config");
      await mkdir(join(homeDir, ".ssh"), { recursive: true });
      await Bun.write(unrelatedPath, original);
      await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
        migrationPreviews: [{
          target: "codex",
          sourcePath: unrelatedPath,
          sourceSha256: sha256(original),
          strategy: "section-aware-persona",
        }],
      }));
      await expect(applyProfileMigration({
        draftDir,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: false,
      })).rejects.toThrow("not a recognized codex instruction file");

      const sourcePath = join(homeDir, ".codex", "AGENTS.md");
      const symlinkTarget = join(homeDir, "codex-source.md");
      await mkdir(join(homeDir, ".codex"), { recursive: true });
      await Bun.write(symlinkTarget, original);
      await symlink(symlinkTarget, sourcePath);
      await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
        migrationPreviews: [{
          target: "codex",
          sourcePath,
          sourceSha256: sha256(original),
          strategy: "section-aware-persona",
        }],
      }));
      await expect(applyProfileMigration({
        draftDir,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: false,
      })).rejects.toThrow("Refusing symlinked codex instruction file");
      await rm(sourcePath);
      await Bun.write(sourcePath, original);
      await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
        migrationPreviews: [{
          target: "codex",
          sourcePath,
          sourceSha256: sha256(original),
          strategy: "section-aware-persona",
        }],
      }));
      await symlink(outsidePreview, join(draftDir, "migration-previews", "codex.md"));
      await expect(applyProfileMigration({
        draftDir,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: false,
      })).rejects.toThrow("migration preview must remain inside");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("restores byte-exact backups and recovers an applying transaction", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-migration-bytes-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(homeDir, ".gentlesmith");
    const draftDir = join(root, "draft");
    const sourcePath = join(homeDir, ".codex", "AGENTS.md");
    const original = Buffer.from([0x23, 0x20, 0xff, 0x0a]);
    const migrated = "<!-- gentlesmith-migration-preview target=codex -->\nNew Jarvis.\n";

    try {
      await mkdir(join(homeDir, ".codex"), { recursive: true });
      await mkdir(join(draftDir, "migration-previews"), { recursive: true });
      await writeFile(sourcePath, original);
      await Bun.write(join(draftDir, "migration-previews", "codex.md"), migrated);
      await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
        migrationPreviews: [{
          target: "codex",
          sourcePath,
          sourceSha256: sha256(original),
          strategy: "section-aware-persona",
        }],
      }));

      const applied = await applyProfileMigration({
        draftDir,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: true,
      });
      const transactionPath = join(
        runtimeHome,
        "backups",
        "profile-migrations",
        applied.transactionId!,
        "transaction.json",
      );
      const transaction = JSON.parse(await readFile(transactionPath, "utf8"));
      transaction.status = "rolling-back";
      await Bun.write(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
      await writeFile(sourcePath, original);

      const recovered = await rollbackProfileMigration({
        transactionId: applied.transactionId!,
        runtimeHome,
        homeDir,
        apply: true,
      });
      expect(recovered.rolledBack).toBe(true);
      expect(Buffer.compare(await readFile(sourcePath), original)).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("serializes concurrent applies for the same live instruction file", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-migration-concurrent-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(homeDir, ".gentlesmith");
    const draftDir = join(root, "draft");
    const sourcePath = join(homeDir, ".codex", "AGENTS.md");
    const original = "Old persona.\n";
    const migrated = "<!-- gentlesmith-migration-preview target=codex -->\nNew Jarvis.\n";

    try {
      await mkdir(join(homeDir, ".codex"), { recursive: true });
      await mkdir(join(draftDir, "migration-previews"), { recursive: true });
      await Bun.write(sourcePath, original);
      await Bun.write(join(draftDir, "migration-previews", "codex.md"), migrated);
      await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
        migrationPreviews: [{
          target: "codex",
          sourcePath,
          sourceSha256: sha256(original),
          strategy: "section-aware-persona",
        }],
      }));

      const outcomes = await Promise.allSettled([
        applyProfileMigration({
          draftDir,
          target: "codex",
          runtimeHome,
          homeDir,
          apply: true,
        }),
        applyProfileMigration({
          draftDir,
          target: "codex",
          runtimeHome,
          homeDir,
          apply: true,
        }),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
      expect(await readFile(sourcePath, "utf8")).toBe(migrated);
      expect(await readdir(join(runtimeHome, "backups", "profile-migrations"))).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("serializes apply and rollback operations for the same source", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-profile-migration-race-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(homeDir, ".gentlesmith");
    const firstDraft = join(root, "first-draft");
    const secondDraft = join(root, "second-draft");
    const sourcePath = join(homeDir, ".codex", "AGENTS.md");
    const original = "Old persona.\n";
    const first = "<!-- gentlesmith-migration-preview target=codex -->\nJarvis one.\n";
    const second = "<!-- gentlesmith-migration-preview target=codex -->\nJarvis two.\n";

    try {
      await mkdir(join(homeDir, ".codex"), { recursive: true });
      await mkdir(join(firstDraft, "migration-previews"), { recursive: true });
      await mkdir(join(secondDraft, "migration-previews"), { recursive: true });
      await Bun.write(sourcePath, original);
      await writeMigrationDraft(firstDraft, sourcePath, original, first);
      const applied = await applyProfileMigration({
        draftDir: firstDraft,
        target: "codex",
        runtimeHome,
        homeDir,
        apply: true,
      });
      await writeMigrationDraft(secondDraft, sourcePath, first, second);

      const outcomes = await Promise.allSettled([
        rollbackProfileMigration({
          transactionId: applied.transactionId!,
          runtimeHome,
          homeDir,
          apply: true,
        }),
        applyProfileMigration({
          draftDir: secondDraft,
          target: "codex",
          runtimeHome,
          homeDir,
          apply: true,
        }),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
      expect([original, second]).toContain(await readFile(sourcePath, "utf8"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function sha256(content: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

async function writeMigrationDraft(
  draftDir: string,
  sourcePath: string,
  source: string,
  preview: string,
): Promise<void> {
  await Bun.write(join(draftDir, "migration-previews", "codex.md"), preview);
  await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
    migrationPreviews: [{
      target: "codex",
      sourcePath,
      sourceSha256: sha256(source),
      strategy: "section-aware-persona",
    }],
  }));
}
