import { homedir } from "node:os";
import { redactSecrets, type SecretKind } from "../domain/secret-detection";

export const ENGINE_IDS = ["codex", "claude", "gemini", "opencode"] as const;

export type EngineId = (typeof ENGINE_IDS)[number];

export type GenerationStage = "starting" | "completed";

export interface GenerationProgress {
  stage: GenerationStage;
  engine: EngineId;
  elapsedMs: number;
}

export interface GenerationOptions {
  timeoutMs?: number;
  model?: string;
  homeDir?: string;
  onProgress?(progress: GenerationProgress): void;
}

export interface GenerationEngine {
  readonly id: EngineId;
  readonly label: string;
  available(): boolean;
  generate(prompt: string, options?: GenerationOptions): Promise<EngineGeneration>;
}

export interface EngineGeneration {
  content: string;
  activity?: EngineActivityEvent[];
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export interface EngineActivityEvent {
  type: "step" | "tool" | "reasoning";
  name?: string;
  status: string;
}

export interface AgentProposal {
  engine: EngineId;
  content: string;
  activity?: EngineActivityEvent[];
  redactions?: {
    secrets: Partial<Record<SecretKind, number>>;
    homePaths: number;
  };
  metrics: {
    durationMs: number;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export interface EngineProbeResult {
  engine: EngineId;
  model?: string;
  routable: true;
  durationMs: number;
}

const ENGINE_PROBE_MARKER = "GENTLESMITH_PROBE_OK";

export async function probeGenerationEngine(
  engine: GenerationEngine,
  options: GenerationOptions = {},
): Promise<EngineProbeResult> {
  if (!engine.available()) throw new Error(`${engine.label} is not available on PATH.`);
  const startedAt = performance.now();
  const generated = await engine.generate(
    redactSecrets(`Reply with exactly ${ENGINE_PROBE_MARKER}.`, { homeDir: options.homeDir ?? homedir() }).text,
    {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? 30_000, 30_000),
      onProgress: undefined,
    },
  );
  if (!generated.content.includes(ENGINE_PROBE_MARKER)) {
    throw new Error(`${engine.label} did not return the verification marker for model ${options.model ?? "(unspecified)"}.`);
  }
  return {
    engine: engine.id,
    model: options.model,
    routable: true,
    durationMs: Math.round(performance.now() - startedAt),
  };
}

export async function generateAgentProposal(
  prompt: string,
  engine: GenerationEngine,
  options: GenerationOptions = {},
): Promise<AgentProposal> {
  if (!engine.available()) {
    throw new Error(`${engine.label} is not available on PATH.`);
  }

  const startedAt = performance.now();
  options.onProgress?.({ stage: "starting", engine: engine.id, elapsedMs: 0 });
  const redaction = redactSecrets(prompt, { homeDir: options.homeDir ?? homedir() });
  const generated = await engine.generate(redaction.text, options);
  const content = generated.content.trim();
  const durationMs = Math.round(performance.now() - startedAt);
  if (!content) {
    throw new Error(`${engine.label} returned an empty proposal.`);
  }
  options.onProgress?.({ stage: "completed", engine: engine.id, elapsedMs: durationMs });

  return {
    engine: engine.id,
    content,
    ...(generated.activity?.length ? { activity: generated.activity } : {}),
    ...(redaction.homePaths || Object.keys(redaction.counts).length
      ? { redactions: { secrets: redaction.counts, homePaths: redaction.homePaths } }
      : {}),
    metrics: {
      durationMs,
      model: options.model,
      ...generated.usage,
    },
  };
}
