import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listMigrationDrafts,
  listMigrationTransactions,
  preferLocalProfileOverrides,
  rankAlignmentProfiles,
  suggestAlignmentProfileName,
} from "../src/application/profile-migration-cockpit";

describe("profile migration cockpit", () => {
  test("lists reviewable drafts and rollbackable transactions newest first", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-migration-cockpit-"));
    const runtimeHome = join(root, "runtime");
    const draftsRoot = join(root, ".gentlesmith-drafts");
    const olderDraft = join(draftsRoot, "older");
    const newerDraft = join(draftsRoot, "newer");
    const transactionsRoot = join(runtimeHome, "backups", "profile-migrations");

    try {
      await writeDraft(olderDraft, "Older Jarvis", ["codex"]);
      await Bun.sleep(5);
      await writeDraft(newerDraft, "Newer Jarvis", ["claude", "codex"]);

      await writeTransaction(transactionsRoot, "tx-rolled-back", {
        target: "claude",
        status: "rolled-back",
        createdAt: "2026-06-13T09:00:00.000Z",
      });
      await writeTransaction(transactionsRoot, "tx-applied", {
        target: "codex",
        status: "applied",
        createdAt: "2026-06-13T10:00:00.000Z",
      });

      const drafts = await listMigrationDrafts(root);
      expect(drafts.map((draft) => draft.name)).toEqual(["newer", "older"]);
      expect(drafts[0].targets).toEqual(["claude", "codex"]);

      const transactions = await listMigrationTransactions(runtimeHome);
      expect(transactions).toEqual([{
        id: "tx-applied",
        target: "codex",
        sourcePath: "/tmp/codex.md",
        createdAt: "2026-06-13T10:00:00.000Z",
        status: "applied",
      }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("ignores malformed bundles instead of breaking the cockpit", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-migration-cockpit-invalid-"));
    try {
      await mkdir(join(root, ".gentlesmith-drafts", "broken"), { recursive: true });
      await Bun.write(
        join(root, ".gentlesmith-drafts", "broken", "draft-review.json"),
        "{not-json",
      );
      expect(await listMigrationDrafts(root)).toEqual([]);
      expect(await listMigrationTransactions(join(root, "runtime"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("ranks the active personal profile before bundled defaults", () => {
    const ranked = rankAlignmentProfiles([
      { name: "jarvis", isLocal: false },
      { name: "trader", isLocal: true },
      { name: "local-owner", isLocal: true },
    ], ["local-owner", "local-owner", "jarvis"]);
    expect(ranked.map((profile) => profile.name)).toEqual([
      "local-owner",
      "jarvis",
      "trader",
    ]);
  });

  test("suggests the primary persona instead of the local storage name", () => {
    expect(suggestAlignmentProfileName({
      name: "local-owner",
      include: ["persona/jarvis", "rules/safety"],
    })).toBe("jarvis");
    expect(suggestAlignmentProfileName({
      name: "local-finance",
      include: ["rules/safety"],
    })).toBe("finance");
  });

  test("uses the local profile when a bundled profile has the same name", () => {
    const profiles = preferLocalProfileOverrides([
      { name: "jarvis", isLocal: false, file: "/package/jarvis.yaml" },
      { name: "jarvis", isLocal: true, file: "/home/jarvis.yaml" },
      { name: "surgical", isLocal: false, file: "/package/surgical.yaml" },
    ]);
    expect(profiles.map((profile) => profile.file)).toEqual([
      "/home/jarvis.yaml",
      "/package/surgical.yaml",
    ]);
  });
});

async function writeDraft(path: string, desiredState: string, targets: string[]): Promise<void> {
  await mkdir(join(path, "migration-previews"), { recursive: true });
  await Bun.write(
    join(path, "gentlesmith.profile.yaml"),
    `schemaVersion: 1\nname: ${path.split("/").at(-1)}\nartifacts: []\n`,
  );
  for (const target of targets) {
    await Bun.write(
      join(path, "migration-previews", `${target}.md`),
      `<!-- gentlesmith-migration-preview target=${target} -->\nPreview.\n`,
    );
  }
  await Bun.write(join(path, "draft-review.json"), JSON.stringify({
    desiredState,
    migrationPreviews: targets.map((target) => ({
      target,
      sourcePath: `/tmp/${target}.md`,
      sourceSha256: "a".repeat(64),
      strategy: "marked-persona",
    })),
  }));
}

async function writeTransaction(
  root: string,
  id: string,
  input: { target: string; status: string; createdAt: string },
): Promise<void> {
  const path = join(root, id);
  await mkdir(path, { recursive: true });
  await Bun.write(join(path, "transaction.json"), JSON.stringify({
    schemaVersion: 1,
    id,
    target: input.target,
    sourcePath: `/tmp/${input.target}.md`,
    previewPath: `/tmp/${input.target}-preview.md`,
    backupPath: join(path, "before.md"),
    beforeSha256: "a".repeat(64),
    appliedSha256: "b".repeat(64),
    createdAt: input.createdAt,
    status: input.status,
  }));
}
