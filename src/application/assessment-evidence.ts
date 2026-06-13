import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { ScanSetupResult } from "./scan-setup";

export interface AssessmentEnvironmentEvidence {
  schemaVersion: 2;
  instructionOwnership: Array<{
    path: string;
    evidenceClass: "live-instruction" | "rendered-preview";
    size: number;
    sha256: string;
    fileIdentity: string;
    markers: string[];
    fingerprints: string[];
    personaOwners: string[];
    hasPersonaConflict: boolean;
  }>;
  gentlesmith: {
    profiles: Array<{
      path: string;
      name?: string;
      description?: string;
      include: string[];
    }>;
    targets: Array<{
      path: string;
      agent?: string;
      profile?: string;
      destination?: string;
      resolvedDestination?: string;
      destinationFileIdentity?: string;
      mode?: string;
      enabled?: boolean;
    }>;
    renderedOutputs: Array<{
      path: string;
      size: number;
      sha256: string;
      markers: string[];
      fingerprints: string[];
    }>;
  };
  gentleAi: {
    statePath?: string;
    installedAgents: string[];
    recordedPersona?: string;
    backups: Array<{
      manifestPath: string;
      createdAt?: string;
      createdByVersion?: string;
      source?: string;
      relevantPaths: string[];
    }>;
  };
  warnings: string[];
}

export async function collectAssessmentEnvironmentEvidence(
  scan: ScanSetupResult,
): Promise<AssessmentEnvironmentEvidence> {
  const warnings: string[] = [];
  const gentlesmithHome = join(scan.homeDir, ".gentlesmith");
  const gentleAiHome = join(scan.homeDir, ".gentle-ai");

  return {
    schemaVersion: 2,
    instructionOwnership: await collectFingerprints(
      scan.candidates.map((candidate) => candidate.path),
      warnings,
      "live-instruction",
    ),
    gentlesmith: {
      profiles: await collectProfiles(join(gentlesmithHome, "profiles"), warnings),
      targets: await collectTargets(join(gentlesmithHome, "targets"), scan.homeDir, warnings),
      renderedOutputs: await collectFingerprints(
        await listFiles(join(gentlesmithHome, ".last-rendered"), ".md", warnings),
        warnings,
        "rendered-preview",
      ),
    },
    gentleAi: await collectGentleAiEvidence(gentleAiHome, warnings),
    warnings,
  };
}

export function assessmentEvidenceNeedsRefresh(
  evidence: AssessmentEnvironmentEvidence | undefined,
): boolean {
  return evidence?.schemaVersion !== 2;
}

async function collectProfiles(directory: string, warnings: string[]) {
  const result: AssessmentEnvironmentEvidence["gentlesmith"]["profiles"] = [];
  for (const path of await listFiles(directory, ".yaml", warnings)) {
    try {
      const parsed = parseYaml(await readFile(path, "utf8")) as Record<string, unknown>;
      result.push({
        path,
        name: stringValue(parsed.name),
        description: stringValue(parsed.description),
        include: stringArray(parsed.include),
      });
    } catch (error) {
      warnings.push(`could not inspect Gentlesmith profile ${path}: ${errorMessage(error)}`);
    }
  }
  return result;
}

async function collectTargets(directory: string, homeDir: string, warnings: string[]) {
  const result: AssessmentEnvironmentEvidence["gentlesmith"]["targets"] = [];
  for (const path of await listFiles(directory, ".yaml", warnings)) {
    try {
      const parsed = parseYaml(await readFile(path, "utf8")) as Record<string, unknown>;
      const destination = stringValue(parsed.destination);
      const resolvedDestination = destination?.startsWith("~/")
        ? join(homeDir, destination.slice(2))
        : destination;
      let destinationFileIdentity: string | undefined;
      if (resolvedDestination && existsSync(resolvedDestination)) {
        const destinationStat = await stat(resolvedDestination);
        destinationFileIdentity = `${destinationStat.dev}:${destinationStat.ino}`;
      }
      result.push({
        path,
        agent: stringValue(parsed.agent),
        profile: stringValue(parsed.profile),
        destination,
        resolvedDestination,
        destinationFileIdentity,
        mode: stringValue(parsed.mode),
        enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : undefined,
      });
    } catch (error) {
      warnings.push(`could not inspect Gentlesmith target ${path}: ${errorMessage(error)}`);
    }
  }
  return result;
}

async function collectGentleAiEvidence(
  directory: string,
  warnings: string[],
): Promise<AssessmentEnvironmentEvidence["gentleAi"]> {
  const statePath = join(directory, "state.json");
  let installedAgents: string[] = [];
  let recordedPersona: string | undefined;
  if (existsSync(statePath)) {
    try {
      const state = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
      installedAgents = stringArray(state.installed_agents);
      recordedPersona = findPersona(state);
    } catch (error) {
      warnings.push(`could not inspect gentle-ai state ${statePath}: ${errorMessage(error)}`);
    }
  }

  const backups: AssessmentEnvironmentEvidence["gentleAi"]["backups"] = [];
  const backupsDir = join(directory, "backups");
  for (const manifestPath of await listNestedManifestFiles(backupsDir, warnings)) {
    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
      const entries = Array.isArray(manifest.files)
        ? manifest.files
        : Array.isArray(manifest.entries)
          ? manifest.entries
          : [];
      const relevantPaths = entries.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const path = stringValue((entry as Record<string, unknown>).original_path);
        return path && isInstructionPath(path) ? [path] : [];
      });
      if (relevantPaths.length === 0) continue;
      backups.push({
        manifestPath,
        createdAt: stringValue(manifest.created_at),
        createdByVersion: stringValue(manifest.created_by_version),
        source: stringValue(manifest.source),
        relevantPaths,
      });
    } catch (error) {
      warnings.push(`could not inspect gentle-ai backup ${manifestPath}: ${errorMessage(error)}`);
    }
  }

  return {
    statePath: existsSync(statePath) ? statePath : undefined,
    installedAgents,
    recordedPersona,
    backups: backups.sort((left, right) =>
      (right.createdAt ?? "").localeCompare(left.createdAt ?? "")
    ),
  };
}

async function collectFingerprints(
  paths: string[],
  warnings: string[],
  evidenceClass: "live-instruction" | "rendered-preview",
) {
  const result: AssessmentEnvironmentEvidence["instructionOwnership"] = [];
  for (const path of paths) {
    try {
      const content = await readFile(path, "utf8");
      const fileStat = await stat(path);
      const fingerprints = detectFingerprints(content);
      const personaOwners = [
        ...(fingerprints.includes("jarvis-persona") ? ["gentlesmith-jarvis"] : []),
        ...(fingerprints.includes("gentleman-senior-architect") ? ["gentle-ai-gentleman"] : []),
      ];
      result.push({
        path,
        evidenceClass,
        size: fileStat.size,
        sha256: createHash("sha256").update(content).digest("hex"),
        fileIdentity: `${fileStat.dev}:${fileStat.ino}`,
        markers: Array.from(content.matchAll(/<!--\s*([^>]+?)\s*-->/g))
          .map((match) => match[1])
          .filter((marker) => /gentle-ai|gentlesmith/i.test(marker)),
        fingerprints,
        personaOwners,
        hasPersonaConflict: personaOwners.length > 1,
      });
    } catch (error) {
      warnings.push(`could not fingerprint ${path}: ${errorMessage(error)}`);
    }
  }
  return result;
}

function detectFingerprints(content: string): string[] {
  const fingerprints: Array<[string, RegExp]> = [
    ["jarvis-persona", /Jarvis-style technical assistant/i],
    ["gentleman-senior-architect", /Senior Architect, 15\+ years experience, GDE & MVP/i],
    ["rioplatense-language", /Rioplatense Spanish|Rioplatense slang|voseo/i],
    ["key-learnings", /^## Key Learnings$/m],
    ["engram-protocol", /gentle-ai:engram-protocol/i],
    ["agent-teams-lite", /Agent Teams Lite/i],
  ];
  return fingerprints.flatMap(([name, pattern]) => pattern.test(content) ? [name] : []);
}

async function listFiles(directory: string, suffix: string, warnings: string[]): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .map((entry) => join(directory, entry.name))
      .sort();
  } catch (error) {
    if (!isNotFound(error)) warnings.push(`could not inspect ${directory}: ${errorMessage(error)}`);
    return [];
  }
}

async function listNestedManifestFiles(directory: string, warnings: string[]): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(directory, entry.name, "manifest.json"))
      .filter(existsSync);
  } catch (error) {
    if (!isNotFound(error)) warnings.push(`could not inspect ${directory}: ${errorMessage(error)}`);
    return [];
  }
}

function findPersona(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (key.toLowerCase() === "persona" && typeof nested === "string") return nested;
    const found = findPersona(nested);
    if (found) return found;
  }
  return undefined;
}

function isInstructionPath(path: string): boolean {
  return /\/(AGENTS|CLAUDE|GEMINI)\.md$/i.test(path);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "ENOENT");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
