import {
  ENGINE_IDS,
  type EngineId,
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
    args: (prompt, options) => ["run", ...(options?.model ? ["--model", options.model] : []), prompt],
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
    generate: (prompt, options) => runEngineCommand(buildEngineCommand(id, prompt, options), options),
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
      const detail = summarizeProcessError(stderr || stdout, exitCode);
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
