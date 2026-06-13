import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEngineProfile,
  engineProfileSummary,
  resolveGenerationSelection,
} from "../src/application/engine-profile";
import {
  clearEngineProfile,
  loadEngineProfile,
  saveEngineProfile,
} from "../src/adapters/file-engine-profile-store";

describe("generation engine profiles", () => {
  test("requires an explicit model and marks economical profiles as low confidence", () => {
    expect(() => createEngineProfile({
      engine: "opencode",
      model: " ",
      posture: "economical",
    })).toThrow("explicit model");

    expect(createEngineProfile({
      engine: "opencode",
      model: "opencode/big-pickle",
      posture: "economical",
      configuredAt: "2026-06-13T00:00:00.000Z",
    })).toEqual({
      engine: "opencode",
      model: "opencode/big-pickle",
      posture: "economical",
      risk: "low-confidence",
      configuredAt: "2026-06-13T00:00:00.000Z",
    });
  });

  test("never resolves an unknown implicit model", () => {
    expect(() => resolveGenerationSelection({ explicitEngine: "codex" }))
      .toThrow("requires an explicit --model");
    expect(resolveGenerationSelection({})).toBeUndefined();
  });

  test("uses a matching saved profile and persists it outside the repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-engine-profile-"));
    const path = join(root, "engine.yaml");
    const profile = createEngineProfile({
      engine: "codex",
      model: "gpt-5.4-mini",
      posture: "balanced",
      configuredAt: "2026-06-13T00:00:00.000Z",
    });
    try {
      await saveEngineProfile(path, profile);
      expect(await loadEngineProfile(path)).toEqual(profile);
      expect(resolveGenerationSelection({
        explicitEngine: "codex",
        profile,
      })).toMatchObject({
        engine: "codex",
        model: "gpt-5.4-mini",
        source: "explicit",
      });
      await clearEngineProfile(path);
      expect(await loadEngineProfile(path)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("summarizes the assistant without exposing engine details in the primary UX", () => {
    expect(engineProfileSummary(undefined)).toBe("AI help: setup when needed");
    expect(engineProfileSummary(createEngineProfile({
      engine: "codex",
      model: "gpt-5.4-mini",
      posture: "balanced",
      configuredAt: "2026-06-13T00:00:00.000Z",
    }))).toBe("AI help: balanced · ready");
    expect(engineProfileSummary(createEngineProfile({
      engine: "opencode",
      model: "opencode/big-pickle",
      posture: "economical",
      configuredAt: "2026-06-13T00:00:00.000Z",
    }))).toBe("AI help: economical · review carefully");
  });
});
