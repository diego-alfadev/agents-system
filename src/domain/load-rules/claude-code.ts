import { RULES_CHECKED_AT, type AgentLoadSpec, type LoadRule } from "../load-rules";

const MEMORY = { url: "https://code.claude.com/docs/en/memory", checkedAt: RULES_CHECKED_AT };
const SETTINGS = { url: "https://code.claude.com/docs/en/settings", checkedAt: RULES_CHECKED_AT };
const MCP = { url: "https://code.claude.com/docs/en/mcp", checkedAt: RULES_CHECKED_AT };
const SKILLS = { url: "https://code.claude.com/docs/en/skills", checkedAt: RULES_CHECKED_AT };
const SUBAGENTS = { url: "https://code.claude.com/docs/en/sub-agents", checkedAt: RULES_CHECKED_AT };

const agent = "claude-code" as const;
const INSTRUCTION_LIMIT = { maxBytes: 4 * 1024 * 1024, scope: "per_file", label: "4 MiB" } as const;
const IMPORTS = { maxDepth: 4 };

const rules: LoadRule[] = [
  {
    id: "claude-managed-instructions", agent, artifactKind: "instructions", scope: "managed",
    pathPatterns: ["${SYSTEM_ROOT}/Library/Application Support/ClaudeCode/CLAUDE.md"], platforms: ["darwin"],
    discovery: "fixed", loadTiming: "eager", merge: "concat", orderKey: 0, imports: IMPORTS, source: MEMORY,
  },
  {
    id: "claude-managed-instructions-linux", agent, artifactKind: "instructions", scope: "managed",
    pathPatterns: ["${SYSTEM_ROOT}/etc/claude-code/CLAUDE.md"], platforms: ["linux"],
    discovery: "fixed", loadTiming: "eager", merge: "concat", orderKey: 0, imports: IMPORTS, source: MEMORY,
  },
  {
    id: "claude-user-instructions", agent, artifactKind: "instructions", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/CLAUDE.md"], discovery: "fixed", loadTiming: "eager", merge: "concat",
    orderKey: 10, imports: IMPORTS, limits: INSTRUCTION_LIMIT, source: MEMORY,
  },
  {
    id: "claude-user-rules", agent, artifactKind: "rule", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/rules/**/*.md"], discovery: "glob", activation: "paths_frontmatter",
    loadTiming: "eager", merge: "concat", orderKey: 11, source: MEMORY,
  },
  {
    id: "claude-project-instructions", agent, artifactKind: "instructions", scope: "project",
    pathPatterns: ["${DIR}/CLAUDE.md", "${DIR}/.claude/CLAUDE.md", "${DIR}/CLAUDE.local.md"],
    discovery: "walk_root_to_cwd", perDirSelection: "all", loadTiming: "eager", merge: "concat",
    orderKey: 20, imports: IMPORTS, limits: INSTRUCTION_LIMIT, source: MEMORY,
  },
  {
    id: "claude-project-agents-md", agent, artifactKind: "instructions", scope: "project",
    pathPatterns: ["${DIR}/AGENTS.md", "${DIR}/.claude/AGENTS.md"], discovery: "walk_root_to_cwd",
    fallbackOf: ["claude-project-instructions"], loadTiming: "eager", merge: "concat", orderKey: 21,
    imports: IMPORTS, limits: INSTRUCTION_LIMIT,
    note: "default claude-md-or-agents-md: read only if no CLAUDE.md, .claude/CLAUDE.md or CLAUDE.local.md in cwd or above",
    source: MEMORY,
  },
  {
    id: "claude-project-rules", agent, artifactKind: "rule", scope: "project",
    pathPatterns: ["${PROJECT_ROOT}/.claude/rules/**/*.md"], discovery: "glob", activation: "paths_frontmatter",
    loadTiming: "eager", merge: "concat", orderKey: 22, source: MEMORY,
  },
  {
    id: "claude-user-settings", agent, artifactKind: "settings", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/settings.json"], discovery: "fixed", loadTiming: "eager",
    merge: "override_key", orderKey: 30, source: SETTINGS,
  },
  {
    id: "claude-project-settings", agent, artifactKind: "settings", scope: "project",
    pathPatterns: ["${PROJECT_ROOT}/.claude/settings.json"], discovery: "fixed", loadTiming: "eager",
    merge: "override_key", orderKey: 31, source: SETTINGS,
  },
  {
    id: "claude-local-settings", agent, artifactKind: "settings", scope: "project_local",
    pathPatterns: ["${PROJECT_ROOT}/.claude/settings.local.json"], discovery: "fixed", loadTiming: "eager",
    merge: "override_key", orderKey: 32, source: SETTINGS,
  },
  {
    id: "claude-user-mcp", agent, artifactKind: "mcp", scope: "user",
    pathPatterns: ["${CLAUDE_JSON_HOME}/.claude.json"], discovery: "fixed", loadTiming: "eager",
    merge: "whole_entry", orderKey: 40, note: "user and per-project local servers", source: MCP,
  },
  {
    id: "claude-project-mcp", agent, artifactKind: "mcp", scope: "project",
    pathPatterns: ["${PROJECT_ROOT}/.mcp.json"], discovery: "fixed", loadTiming: "eager",
    merge: "whole_entry", orderKey: 41, source: MCP,
  },
  {
    id: "claude-user-skills", agent, artifactKind: "skill", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/skills/*/SKILL.md"], discovery: "glob", loadTiming: "metadata_eager_body_lazy",
    merge: "namespace_both", orderKey: 50, source: SKILLS,
  },
  {
    id: "claude-project-skills", agent, artifactKind: "skill", scope: "project",
    pathPatterns: ["${DIR}/.claude/skills/*/SKILL.md"], discovery: "walk_up_to_project_root",
    loadTiming: "metadata_eager_body_lazy", merge: "namespace_both", orderKey: 51, source: SKILLS,
  },
  {
    id: "claude-user-subagents", agent, artifactKind: "subagent", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/agents/*.md"], discovery: "glob", loadTiming: "metadata_eager_body_lazy",
    merge: "override_key", orderKey: 60, source: SUBAGENTS,
  },
  {
    id: "claude-project-subagents", agent, artifactKind: "subagent", scope: "project",
    pathPatterns: ["${PROJECT_ROOT}/.claude/agents/*.md"], discovery: "glob", loadTiming: "metadata_eager_body_lazy",
    merge: "override_key", orderKey: 61, source: SUBAGENTS,
  },
  {
    id: "claude-subdirectory-instructions", agent, artifactKind: "instructions", scope: "directory",
    pathPatterns: ["${CWD}/**/CLAUDE.md"], discovery: "subtree_lazy", subtree: "lazy",
    loadTiming: "lazy_on_file_access", merge: "concat", orderKey: 90,
    note: "subdirectories below cwd are not walked; Claude Code loads their CLAUDE.md, CLAUDE.local.md and .claude/rules when a file there is accessed",
    source: MEMORY,
  },
];

export const CLAUDE_CODE_LOAD_SPEC: AgentLoadSpec = {
  agent,
  label: "Claude Code",
  configHome: { env: ["CLAUDE_CONFIG_DIR"], default: "${HOME}/.claude" },
  vars: { CLAUDE_JSON_HOME: { env: ["CLAUDE_CONFIG_DIR"], default: "${HOME}" } },
  rules,
};
