import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import type { ProfileManifestV1 } from "../domain/profile";
import type { RehydrationEnvironmentEvidence } from "../application/rehydration-plan";
import { findVerifiedRehydrationRecipe } from "../application/rehydration-recipes";

export async function collectLocalRehydrationEnvironment(input: {
  profile: ProfileManifestV1;
  homeDir: string;
  pathEnv?: string;
  env?: Record<string, string | undefined>;
}): Promise<RehydrationEnvironmentEvidence> {
  const executableNames = Array.from(new Set(
    (input.profile.capabilities ?? []).flatMap((capability) => {
      const recipe = findVerifiedRehydrationRecipe(capability.id, capability.type);
      return recipe ? [recipe.runtime.executable] : [];
    }),
  )).sort();
  const availableExecutables: string[] = [];
  for (const name of executableNames) {
    if (await executableOnPath(name, input.pathEnv ?? input.env?.PATH ?? "")) {
      availableExecutables.push(name);
    }
  }

  const environmentVariables = Array.from(new Set(
    (input.profile.capabilities ?? []).flatMap((capability) =>
      (capability.env ?? []).flatMap((entry) => input.env?.[entry.name] ? [entry.name] : [])
    ),
  )).sort();
  const existingLocalPaths: string[] = [];
  for (const localPath of (input.profile.capabilities ?? []).flatMap((capability) => capability.localPaths ?? [])) {
    const resolved = resolveLocalPath(localPath.path, input.homeDir);
    if (await pathExists(resolved)) existingLocalPaths.push(localPath.path);
  }

  return { availableExecutables, environmentVariables, existingLocalPaths };
}

async function executableOnPath(name: string, pathEnv: string): Promise<boolean> {
  for (const root of pathEnv.split(delimiter).filter(Boolean)) {
    try {
      const candidate = join(root, name);
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return true;
    } catch {
      // Continue through PATH entries.
    }
  }
  return false;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveLocalPath(path: string, homeDir: string): string {
  if (path === "~") return homeDir;
  if (path.startsWith("~/")) return join(homeDir, path.slice(2));
  return isAbsolute(path) ? path : join(homeDir, path);
}
