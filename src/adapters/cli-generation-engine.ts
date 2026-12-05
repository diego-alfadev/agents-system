import {
  ENGINE_IDS,
  type EngineId,
  type EngineActivityEvent,
  type EngineGeneration,
  type GenerationEngine,
  type GenerationOptions,
} from "../application/generation-engine";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

interface EngineDefinition {
  label: string;
  command: string;
  args(prompt: string, options?: GenerationOptions): string[];
}

const ENGINE_DEFINITIONS: Record<EngineId, EngineDefinition> = {
  codex: {
    label: "Codex",
    command: "codex",
    args: (prompt, options) => [
      "exec",
      "--sandbox",
      "read-only",
      "--ephemeral",
      "--skip-git-repo-check",
      ...(options?.model ? ["--model", options.model] : []),
      prompt,
    ],
  },
  claude: {
    label: "Claude Code",
    command: "claude",
    args: (prompt, options) => [
      "--permission-mode",
      "plan",
      "--no-session-persistence",
      ...(options?.model ? ["--model", options.model] : []),
      "--print",
      "-p",
      prompt,
    ],
  },
  gemini: {
    label: "Gemini CLI",
    command: "gemini",
    args: (prompt, options) => [
      "--approval-mode",
      "plan",
      ...(options?.model ? ["--model", options.model] : []),
      "-p",
      prompt,
    ],
  },
  opencode: {
    label: "OpenCode",
    command: "opencode",
    args: (prompt, options) => [
      "run",
      "--format",
      "json",
      ...(options?.model ? ["--model", options.model] : []),
      prompt,
    ],
  },
};

export interface EngineCommand {
  command: string;
  args: string[];
}

export function isEngineId(value: string): value is EngineId {
  return ENGINE_IDS.includes(value as EngineId);
}

export function buildEngineCommand(
  id: EngineId,
  prompt: string,
  options: GenerationOptions = {},
): EngineCommand {
  const definition = ENGINE_DEFINITIONS[id];
  return {
    command: definition.command,
    args: definition.args(prompt, options),
  };
}

export function createCliGenerationEngine(id: EngineId): GenerationEngine {
  const definition = ENGINE_DEFINITIONS[id];

  return {
    id,
    label: definition.label,
    available: () => Bun.which(definition.command) !== null,
    generate: async (prompt, options) => {
      const output = await runEngineCommand(buildEngineCommand(id, prompt, options), options);
      return parseEngineGeneration(id, output);
    },
  };
}

export function listCliGenerationEngines(): Array<{
  id: EngineId;
  label: string;
  available: boolean;
}> {
  return ENGINE_IDS.map((id) => {
    const engine = createCliGenerationEngine(id);
    return {
      id,
      label: engine.label,
      available: engine.available(),
    };
  });
}

export async function discoverCliModels(id: EngineId): Promise<string[]> {
  if (id !== "opencode") return [];
  const process = Bun.spawn({
    cmd: ["opencode", "models"],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const stdoutPromise = new Response(process.stdout).text();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitCode = await Promise.race([
      process.exited,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          process.kill();
          reject(new Error("model discovery timed out"));
        }, 10_000);
      }),
    ]);
    if (exitCode !== 0) return [];
    return parseModelList(id, await stdoutPromise);
  } catch {
    await stdoutPromise.catch(() => "");
    return [];
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function parseModelList(id: EngineId, output: string): string[] {
  if (id !== "opencode") return [];
  return Array.from(new Set(
    output.split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(line)),
  ));
}

export function parseEngineGeneration(id: EngineId, output: string): EngineGeneration {
  if (id !== "opencode") return { content: output };

  const text: string[] = [];
  const activity: EngineActivityEvent[] = [];
  const errors: string[] = [];
  let usage: EngineGeneration["usage"];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as {
        type?: string;
        part?: {
          type?: string;
          text?: string;
          tokens?: {
            input?: number;
            output?: number;
            total?: number;
          };
          tool?: string;
          state?: {
            status?: string;
          };
        };
        error?: {
          name?: string;
          data?: {
            message?: string;
            statusCode?: number;
          };
        };
      };
      if (event.type === "error") {
        const name = event.error?.name ?? "error";
        const status = event.error?.data?.statusCode;
        const message = event.error?.data?.message ?? "Unknown provider error.";
        errors.push(`${name}${status ? ` (${status})` : ""}: ${message}`.slice(0, 800));
      }
      if (event.type === "text" && event.part?.text) text.push(event.part.text);
      if (event.type === "step_start") {
        activity.push({ type: "step", status: "started" });
      }
      if (event.type === "tool_use" || event.part?.type === "tool") {
        activity.push({
          type: "tool",
          name: event.part?.tool,
          status: event.part?.state?.status ?? "observed",
        });
      }
      if (event.type === "reasoning" || event.part?.type === "reasoning") {
        activity.push({ type: "reasoning", status: "observed" });
      }
      if (event.type === "step_finish") {
        activity.push({ type: "step", status: "completed" });
        if (event.part?.tokens) {
          usage = {
            inputTokens: event.part.tokens.input,
            outputTokens: event.part.tokens.output,
            totalTokens: event.part.tokens.total,
          };
        }
      }
    } catch {
      continue;
    }
  }

  if (errors.length > 0) throw new Error(`OpenCode ${errors.join(" | ")}`);

  return {
    content: text.join("\n"),
    usage,
    activity,
  };
}

async function runEngineCommand(command: EngineCommand, options: GenerationOptions = {}): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const process = Bun.spawn({
    cmd: [command.command, ...command.args],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdoutPromise = new Response(process.stdout).text();
  const stderrPromise = new Response(process.stderr).text();

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitCode = await Promise.race([
      process.exited,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          process.kill();
          reject(new Error(`${command.command} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }),
    ]);
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);

    if (exitCode !== 0) {
      const detail = summarizeProcessError(stderr.trim() ? stderr : stdout, exitCode);
      throw new Error(`${command.command} failed: ${detail}`);
    }

    return stdout;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function summarizeProcessError(output: string, exitCode: number): string {
  const lines = output.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith("user"))
    .filter((line) => !line.startsWith("Act as a Gentlesmith"))
    .filter((line) => !line.startsWith("Scan evidence (JSON):"));
  const preferred = lines.filter((line) =>
    /error|failed|limit|quota|credit|auth|permission|timed out/i.test(line)
  );
  const selected = (preferred.length > 0 ? preferred : lines).slice(-3);
  const summary = selected.join(" | ");
  return summary.slice(0, 1200) || `exit code ${exitCode}`;
}
