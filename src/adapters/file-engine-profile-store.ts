import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  createEngineProfile,
  type EngineProfile,
  type EnginePosture,
} from "../application/engine-profile";
import { ENGINE_IDS, type EngineId } from "../application/generation-engine";

export async function loadEngineProfile(path: string): Promise<EngineProfile | undefined> {
  if (!existsSync(path)) return undefined;
  const parsed = parseYaml(await readFile(path, "utf8")) as Record<string, unknown>;
  if (!isEngineId(parsed.engine)) throw new Error(`Invalid engine profile at ${path}: unknown engine.`);
  if (typeof parsed.model !== "string") throw new Error(`Invalid engine profile at ${path}: model is required.`);
  if (!isEnginePosture(parsed.posture)) {
    throw new Error(`Invalid engine profile at ${path}: posture must be quality, balanced, economical, or custom.`);
  }
  return createEngineProfile({
    engine: parsed.engine,
    model: parsed.model,
    posture: parsed.posture,
    configuredAt: typeof parsed.configuredAt === "string" ? parsed.configuredAt : undefined,
  });
}

export async function saveEngineProfile(path: string, profile: EngineProfile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stringifyYaml(profile), "utf8");
}

export async function clearEngineProfile(path: string): Promise<void> {
  await rm(path, { force: true });
}

function isEnginePosture(value: unknown): value is EnginePosture {
  return value === "quality" || value === "balanced" || value === "economical" || value === "custom";
}

function isEngineId(value: unknown): value is EngineId {
  return typeof value === "string" && ENGINE_IDS.includes(value as EngineId);
}
