import type { EngineId } from "./generation-engine";

export const ENGINE_POSTURES = ["quality", "balanced", "economical", "custom"] as const;

export type EnginePosture = (typeof ENGINE_POSTURES)[number];
export type EngineRisk = "standard" | "low-confidence";
export type AssistedTask = "bounded-generation" | "harness-assessment";
export type AssistedTaskReview = "standard" | "strong";

export interface EngineProfile {
  engine: EngineId;
  model: string;
  posture: EnginePosture;
  risk: EngineRisk;
  configuredAt: string;
}

export interface GenerationSelection {
  engine: EngineId;
  model: string;
  posture?: EnginePosture;
  risk?: EngineRisk;
  source: "explicit" | "profile";
}

export function engineRiskForPosture(posture: EnginePosture): EngineRisk {
  return posture === "economical" ? "low-confidence" : "standard";
}

export function engineProfileSummary(profile: EngineProfile | undefined): string {
  if (!profile) return "AI help: setup when needed";
  if (profile.risk === "low-confidence") {
    return `AI help: ${profile.posture} · review carefully`;
  }
  return `AI help: ${profile.posture} · ready`;
}

export function evaluateAssistedTaskRisk(
  task: AssistedTask,
  posture?: EnginePosture,
): { task: AssistedTask; review: AssistedTaskReview; proposalOnly: boolean; notice: string } {
  if (task === "bounded-generation") {
    return {
      task,
      review: "standard",
      proposalOnly: false,
      notice: posture === "economical"
        ? "AI generation: economical mode · review the result."
        : "AI generation: review the result.",
    };
  }
  if (posture === "quality") {
    return {
      task,
      review: "standard",
      proposalOnly: true,
      notice: "Whole-harness assessment: quality mode · review-first.",
    };
  }
  if (posture === "economical") {
    return {
      task,
      review: "strong",
      proposalOnly: true,
      notice: "Whole-harness assessment: economical mode · proposal-only, verify every claim.",
    };
  }
  return {
    task,
    review: "strong",
    proposalOnly: true,
    notice: "Whole-harness assessment: quality recommended · strong review required.",
  };
}

export function createEngineProfile(input: {
  engine: EngineId;
  model: string;
  posture: EnginePosture;
  configuredAt?: string;
}): EngineProfile {
  const model = input.model.trim();
  if (!model) throw new Error("Engine profiles require an explicit model.");
  return {
    engine: input.engine,
    model,
    posture: input.posture,
    risk: engineRiskForPosture(input.posture),
    configuredAt: input.configuredAt ?? new Date().toISOString(),
  };
}

export function resolveGenerationSelection(input: {
  explicitEngine?: EngineId;
  explicitModel?: string;
  profile?: EngineProfile;
}): GenerationSelection | undefined {
  const explicitModel = input.explicitModel?.trim();
  if (input.explicitEngine || explicitModel) {
    const profile = input.profile;
    const engine = input.explicitEngine ?? input.profile?.engine;
    const model = explicitModel || (
      profile && profile.engine === engine ? profile.model : undefined
    );
    if (!engine) {
      throw new Error("An explicit --model requires --engine or a saved engine profile.");
    }
    if (!model) {
      throw new Error(`Engine ${engine} requires an explicit --model or a matching saved engine profile.`);
    }
    return {
      engine,
      model,
      posture: profile?.engine === engine && profile.model === model
        ? profile.posture
        : undefined,
      risk: profile?.engine === engine && profile.model === model
        ? profile.risk
        : undefined,
      source: "explicit",
    };
  }
  if (!input.profile) return undefined;
  return {
    engine: input.profile.engine,
    model: input.profile.model,
    posture: input.profile.posture,
    risk: input.profile.risk,
    source: "profile",
  };
}
