import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SkillHit {
  name: string;
  root: string;
  path: string;
  source: "opencode" | "codex" | "claude" | "gemini" | "agents" | "skills-sh";
  ownership: "external";
  provider?: "gentle-ai-agent-builder";
  registryPath?: string;
  generationEngine?: string;
}

export async function discoverSkills(homeDir = homedir()): Promise<SkillHit[]> {
  const roots: Array<{ source: SkillHit["source"]; root: string }> = [
    { source: "opencode", root: join(homeDir, ".config/opencode/skills") },
    { source: "codex", root: join(homeDir, ".codex/skills") },
    { source: "claude", root: join(homeDir, ".claude/skills") },
    { source: "gemini", root: join(homeDir, ".gemini/skills") },
    { source: "agents", root: join(homeDir, ".agents/skills") },
    { source: "skills-sh", root: join(homeDir, ".skills") },
  ];
  const registryPath = join(homeDir, ".config", "gentle-ai", "custom-agents.json");
  const agentBuilderRegistry = await readAgentBuilderRegistry(registryPath);
  const out: SkillHit[] = [];
  const seen = new Set<string>();

  for (const { source, root } of roots) {
    if (!existsSync(root)) continue;
    for (const skill of await collectSkillDirs(root)) {
      const key = `${source}:${skill.name}:${skill.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const registryEntry = agentBuilderRegistry.get(skill.name);
      const registered = registryEntry?.sources.has(source) ? registryEntry : undefined;
      out.push({
        source,
        root,
        ...skill,
        ownership: "external",
        ...(registered
          ? {
              provider: "gentle-ai-agent-builder" as const,
              registryPath,
              generationEngine: registered.generationEngine,
            }
          : {}),
      });
    }
  }
  return out.sort((a, b) => `${a.source}/${a.name}`.localeCompare(`${b.source}/${b.name}`));
}

async function collectSkillDirs(root: string): Promise<Array<{ name: string; path: string }>> {
  const out: Array<{ name: string; path: string }> = [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const skillPath = join(root, entry.name, "SKILL.md");
    if (existsSync(skillPath)) out.push({ name: entry.name, path: skillPath });
  }
  return out;
}

async function readAgentBuilderRegistry(
  registryPath: string,
): Promise<Map<string, { generationEngine?: string; sources: Set<SkillHit["source"]> }>> {
  if (!existsSync(registryPath)) return new Map();
  try {
    const parsed = JSON.parse(await readFile(registryPath, "utf8")) as {
      agents?: Array<{ name?: unknown; generation_engine?: unknown; installed_agents?: unknown }>;
    };
    const entries = new Map<string, { generationEngine?: string; sources: Set<SkillHit["source"]> }>();
    for (const agent of parsed.agents ?? []) {
      if (typeof agent.name !== "string" || agent.name.trim().length === 0) continue;
      entries.set(agent.name, {
        generationEngine: typeof agent.generation_engine === "string"
          ? agent.generation_engine
          : undefined,
        sources: new Set(Array.isArray(agent.installed_agents)
          ? agent.installed_agents.flatMap(agentBuilderSource)
          : []),
      });
    }
    return entries;
  } catch {
    return new Map();
  }
}

function agentBuilderSource(value: unknown): SkillHit["source"][] {
  if (value === "claude" || value === "claude-code") return ["claude"];
  if (value === "codex") return ["codex"];
  if (value === "gemini" || value === "gemini-cli") return ["gemini"];
  if (value === "opencode") return ["opencode"];
  return [];
}
