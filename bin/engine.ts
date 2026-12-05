#!/usr/bin/env bun

import { input, search, select } from "@inquirer/prompts";
import {
  createEngineProfile,
  ENGINE_POSTURES,
  type EnginePosture,
  type EngineProfile,
} from "../src/application/engine-profile";
import {
  clearEngineProfile,
  loadEngineProfile,
  saveEngineProfile,
} from "../src/adapters/file-engine-profile-store";
import {
  createCliGenerationEngine,
  discoverCliModels,
  isEngineId,
  listCliGenerationEngines,
} from "../src/adapters/cli-generation-engine";
import type { EngineId } from "../src/application/generation-engine";
import { probeGenerationEngine } from "../src/application/generation-engine";
import { ensureRuntimeDirs, resolveRuntimePaths } from "./runtime";

export async function runEngine(args: string[]): Promise<void> {
  const command = args[0] ?? "status";
  const paths = resolveRuntimePaths();
  if (command === "status") {
    console.log(renderEngineProfile(await loadEngineProfile(paths.engineProfileFile)));
    return;
  }
  if (command === "configure") {
    const profile = await configureEngineProfile(args.slice(1));
    console.log("✓ Gentlesmith assistant configured");
    console.log(renderEngineProfile(profile));
    return;
  }
  if (command === "clear") {
    await clearEngineProfile(paths.engineProfileFile);
    console.log("Gentlesmith assistant configuration cleared.");
    console.log("Offline operations remain available.");
    return;
  }
  if (command === "list") {
    console.log(renderAvailableEngines());
    return;
  }
  throw new Error("Unknown engine command. Use `gentlesmith engine status|configure|list|clear`.");
}

export async function configureEngineProfile(args: string[] = []): Promise<EngineProfile> {
  const paths = resolveRuntimePaths();
  await ensureRuntimeDirs(paths);
  const available = listCliGenerationEngines().filter((engine) => engine.available);
  if (available.length === 0) {
    throw new Error(
      "No supported generation engine was found. Offline scan, browse, inspect, render, and export remain available.",
    );
  }

  const explicitEngine = readFlag(args, "--engine");
  if (explicitEngine && !isEngineId(explicitEngine)) {
    throw new Error(`Unknown engine: ${explicitEngine}.`);
  }
  const engine = explicitEngine as EngineId | undefined ?? (
    process.stdin.isTTY
      ? await select({
        message: "Which installed agent should Gentlesmith use?",
        choices: available.map((candidate) => ({
          name: `${candidate.label} (${candidate.id})`,
          value: candidate.id,
        })),
      })
      : undefined
  );
  if (!engine) throw new Error("Non-interactive configuration requires --engine.");
  if (!available.some((candidate) => candidate.id === engine)) {
    throw new Error(`${engine} is not installed or available on PATH.`);
  }

  const explicitPosture = readFlag(args, "--posture");
  if (explicitPosture && !isEnginePosture(explicitPosture)) {
    throw new Error("--posture must be quality, balanced, economical, or custom.");
  }
  const posture = explicitPosture as EnginePosture | undefined ?? (
    process.stdin.isTTY
      ? await select({
        message: "How should Gentlesmith balance quality and cost?",
        default: "balanced",
        choices: [
          { name: "Balanced — recommended default", value: "balanced" },
          { name: "Best quality — complex assessments and migrations", value: "quality" },
          { name: "Economical — lower confidence, stronger review required", value: "economical" },
          { name: "Custom — you control the model and its tradeoffs", value: "custom" },
        ],
      })
      : undefined
  );
  if (!posture) throw new Error("Non-interactive configuration requires --posture.");

  const explicitModel = readFlag(args, "--model");
  const model = explicitModel ?? (
    process.stdin.isTTY ? await chooseModel(engine) : undefined
  );
  if (!model) throw new Error("Non-interactive configuration requires --model.");

  console.log("Checking model access...");
  try {
    await probeGenerationEngine(createCliGenerationEngine(engine), { model });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not verify ${engine}/${model}: ${message}`);
  }
  console.log("✓ Model connection verified");

  const profile = createEngineProfile({ engine, model, posture });
  await saveEngineProfile(paths.engineProfileFile, profile);
  return profile;
}

async function chooseModel(engine: EngineId): Promise<string> {
  const discovered = await discoverCliModels(engine);
  if (discovered.length === 0) {
    return input({
      message: "Which model should power Gentlesmith's AI help?",
      validate: (value) => value.trim() ? true : "An explicit model is required.",
    });
  }
  const custom = "__custom_model__";
  const selected = await search<string>({
    message: "Which model should power Gentlesmith's AI help?",
    source: (term) => {
      const normalized = term?.trim().toLowerCase();
      const matches = normalized
        ? discovered.filter((model) => model.toLowerCase().includes(normalized))
        : discovered;
      return [
        ...matches.slice(0, 40).map((model) => ({ name: model, value: model })),
        { name: "Enter another model…", value: custom },
      ];
    },
  });
  if (selected !== custom) return selected;
  return input({
    message: "Model identifier:",
    validate: (value) => value.trim() ? true : "An explicit model is required.",
  });
}

export function renderEngineProfile(profile: EngineProfile | undefined): string {
  if (!profile) {
    return [
      "gentlesmith — assistant",
      "Not configured.",
      "",
      "Offline operations remain available.",
      "Configure assisted operations with:",
      "  gentlesmith engine configure",
    ].join("\n");
  }
  return [
    "gentlesmith — assistant",
    `Engine:  ${profile.engine}`,
    `Model:   ${profile.model}`,
    `Mode:    ${profile.posture}`,
    `Risk:    ${profile.risk}`,
    profile.risk === "low-confidence"
      ? "Warning: proposals require stronger validation and must remain preview-only."
      : "Assisted operations remain review-first and preview-only.",
  ].join("\n");
}

function renderAvailableEngines(): string {
  return [
    "gentlesmith — available engines",
    ...listCliGenerationEngines().map((engine) =>
      `${engine.available ? "✓" : "·"} ${engine.id.padEnd(8)} ${engine.label}`
    ),
  ].join("\n");
}

function readFlag(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("-") ? value : undefined;
}

function isEnginePosture(value: string): value is EnginePosture {
  return ENGINE_POSTURES.includes(value as EnginePosture);
}
