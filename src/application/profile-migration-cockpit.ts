import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse as parseYAML } from "yaml";

export interface MigrationDraftSummary {
  name: string;
  path: string;
  targets: string[];
  modifiedAt: string;
}

export interface MigrationTransactionSummary {
  id: string;
  target: string;
  sourcePath: string;
  createdAt: string;
  status: "applying" | "applied" | "rolling-back";
}

export function rankAlignmentProfiles<T extends { name: string; isLocal: boolean }>(
  profiles: T[],
  activeTargetProfiles: string[],
): T[] {
  const usage = new Map<string, number>();
  for (const profile of activeTargetProfiles) {
    usage.set(profile, (usage.get(profile) ?? 0) + 1);
  }
  return [...profiles].sort((left, right) =>
    (usage.get(right.name) ?? 0) - (usage.get(left.name) ?? 0) ||
    Number(right.isLocal) - Number(left.isLocal) ||
    left.name.localeCompare(right.name)
  );
}

export function preferLocalProfileOverrides<T extends { name: string; isLocal: boolean }>(
  profiles: T[],
): T[] {
  const byName = new Map<string, T>();
  for (const profile of profiles) {
    const current = byName.get(profile.name);
    if (!current || profile.isLocal) byName.set(profile.name, profile);
  }
  return Array.from(byName.values());
}

export function suggestAlignmentProfileName(profile: {
  name: string;
  include: string[];
}): string {
  const primaryPersona = profile.include.find((ref) => ref.startsWith("persona/"));
  return primaryPersona?.split("/").at(-1) || profile.name.replace(/^local-/, "");
}

export async function listMigrationDrafts(searchRoot: string): Promise<MigrationDraftSummary[]> {
  const draftsRoot = join(searchRoot, ".gentlesmith-drafts");
  if (!existsSync(draftsRoot)) return [];
  const summaries: MigrationDraftSummary[] = [];

  for (const entry of await readdir(draftsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const path = join(draftsRoot, entry.name);
    try {
      const review = JSON.parse(
        await readFile(join(path, "draft-review.json"), "utf8"),
      ) as {
        desiredState?: unknown;
        migrationPreviews?: Array<{ target?: unknown }>;
      };
      const targets = Array.from(new Set(
        (review.migrationPreviews ?? [])
          .map((item) => item.target)
          .filter((target): target is string => typeof target === "string" && target.length > 0),
      )).sort();
      if (targets.length === 0) continue;
      const modifiedAt = (await stat(join(path, "draft-review.json"))).mtime.toISOString();
      const profileName = await readProfileName(path);
      summaries.push({
        name: profileName ?? basename(path),
        path,
        targets,
        modifiedAt,
      });
    } catch {
      // Invalid or partial drafts stay out of the primary cockpit.
    }
  }

  return summaries.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt));
}

async function readProfileName(path: string): Promise<string | undefined> {
  try {
    const manifest = parseYAML(
      await readFile(join(path, "gentlesmith.profile.yaml"), "utf8"),
    ) as { name?: unknown };
    return typeof manifest.name === "string" && manifest.name.trim()
      ? manifest.name.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export async function listMigrationTransactions(
  runtimeHome: string,
): Promise<MigrationTransactionSummary[]> {
  const root = join(runtimeHome, "backups", "profile-migrations");
  if (!existsSync(root)) return [];
  const summaries: MigrationTransactionSummary[] = [];

  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    try {
      const transaction = JSON.parse(
        await readFile(join(root, entry.name, "transaction.json"), "utf8"),
      ) as Partial<MigrationTransactionSummary> & { schemaVersion?: unknown };
      if (
        transaction.schemaVersion !== 1 ||
        transaction.id !== entry.name ||
        typeof transaction.target !== "string" ||
        typeof transaction.sourcePath !== "string" ||
        typeof transaction.createdAt !== "string" ||
        !isRollbackableStatus(transaction.status)
      ) {
        continue;
      }
      summaries.push({
        id: transaction.id,
        target: transaction.target,
        sourcePath: transaction.sourcePath,
        createdAt: transaction.createdAt,
        status: transaction.status,
      });
    } catch {
      // Corrupt transaction metadata is handled by advanced/manual recovery.
    }
  }

  return summaries.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function isRollbackableStatus(
  status: unknown,
): status is MigrationTransactionSummary["status"] {
  return status === "applying" ||
    status === "applied" ||
    status === "rolling-back";
}
