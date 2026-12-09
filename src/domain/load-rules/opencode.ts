import { RULES_CHECKED_AT, type AgentLoadSpec, type LoadRule } from "../load-rules";

const RULES = { url: "https://opencode.ai/docs/rules/", checkedAt: RULES_CHECKED_AT };
const CONFIG_V1 = { url: "https://opencode.ai/v1/docs/config/", checkedAt: RULES_CHECKED_AT };
const CONFIG = { url: "https://opencode.ai/docs/config/", checkedAt: RULES_CHECKED_AT };
const SKILLS = { url: "https://opencode.ai/docs/skills/", checkedAt: RULES_CHECKED_AT };
const AGENTS = { url: "https://opencode.ai/docs/agents/", checkedAt: RULES_CHECKED_AT };

const agent = "opencode" as const;
const CONFIG_FILES = ["${DIR}/opencode.json", "${DIR}/opencode.jsonc", "${DIR}/.opencode/opencode.json", "${DIR}/.opencode/opencode.jsonc"];

const rules: LoadRule[] = [
  {
    id: "opencode-global-instructions", agent, artifactKind: "instructions", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/AGENTS.md"], discovery: "fixed", loadTiming: "eager", merge: "concat",
    orderKey: 0, source: RULES,
  },
  {
    id: "opencode-global-claude-fallback", agent, artifactKind: "instructions", scope: "user",
    pathPatterns: ["${HOME}/.claude/CLAUDE.md"], discovery: "fixed", fallbackOf: ["opencode-global-instructions"],
    loadTiming: "eager", merge: "concat", orderKey: 1, source: RULES,
  },
  {
    id: "opencode-project-instructions", agent, artifactKind: "instructions", scope: "project",
    pathPatterns: ["${DIR}/AGENTS.md", "${DIR}/CLAUDE.md"], discovery: "walk_up_to_fs_root",
    perDirSelection: "first_match", loadTiming: "eager", merge: "concat", orderKey: 10,
    note: "nearest to farthest, stopping below home (or at the project root outside home); CLAUDE.md only where AGENTS.md is absent",
    source: RULES,
  },
  {
    id: "opencode-system-config", agent, artifactKind: "settings", scope: "managed",
    pathPatterns: ["${SYSTEM_ROOT}/Library/Application Support/opencode/opencode.json"], platforms: ["darwin"],
    discovery: "fixed", loadTiming: "eager", merge: "deep_merge", orderKey: 40, source: CONFIG,
  },
  {
    id: "opencode-system-config-linux", agent, artifactKind: "settings", scope: "managed",
    pathPatterns: ["${SYSTEM_ROOT}/etc/opencode/opencode.json"], platforms: ["linux"],
    discovery: "fixed", loadTiming: "eager", merge: "deep_merge", orderKey: 40, source: CONFIG,
  },
  {
    id: "opencode-global-config", agent, artifactKind: "settings", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/opencode.json", "${CONFIG_HOME}/opencode.jsonc"], discovery: "fixed",
    loadTiming: "eager", merge: "deep_merge", orderKey: 20, source: CONFIG_V1,
  },
  {
    id: "opencode-env-config", agent, artifactKind: "settings", scope: "user",
    pathPatterns: ["${ENV:OPENCODE_CONFIG}"], whenEnv: "OPENCODE_CONFIG", discovery: "fixed",
    loadTiming: "eager", merge: "deep_merge", orderKey: 21, source: CONFIG_V1,
  },
  {
    id: "opencode-env-config-dir", agent, artifactKind: "settings", scope: "user",
    pathPatterns: ["${ENV:OPENCODE_CONFIG_DIR}/opencode.json", "${ENV:OPENCODE_CONFIG_DIR}/opencode.jsonc"],
    whenEnv: "OPENCODE_CONFIG_DIR", discovery: "fixed", loadTiming: "eager", merge: "deep_merge", orderKey: 22,
    source: CONFIG_V1,
  },
  {
    id: "opencode-project-config", agent, artifactKind: "settings", scope: "project",
    pathPatterns: CONFIG_FILES, discovery: "walk_up_to_fs_root", loadTiming: "eager", merge: "deep_merge",
    orderKey: 23, source: CONFIG,
  },
  {
    id: "opencode-global-mcp", agent, artifactKind: "mcp", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/opencode.json", "${CONFIG_HOME}/opencode.jsonc"], discovery: "fixed",
    loadTiming: "eager", merge: "deep_merge", orderKey: 30, note: "mcp key", source: CONFIG_V1,
  },
  {
    id: "opencode-project-mcp", agent, artifactKind: "mcp", scope: "project",
    pathPatterns: CONFIG_FILES, discovery: "walk_up_to_fs_root", loadTiming: "eager", merge: "deep_merge",
    orderKey: 31, note: "mcp key", source: CONFIG_V1,
  },
  {
    id: "opencode-global-skills", agent, artifactKind: "skill", scope: "user",
    pathPatterns: ["${HOME}/.claude/skills/*/SKILL.md", "${HOME}/.agents/skills/*/SKILL.md", "${CONFIG_HOME}/skills/*/SKILL.md"],
    discovery: "glob", loadTiming: "metadata_eager_body_lazy", merge: "later_registration", orderKey: 50, source: SKILLS,
  },
  {
    id: "opencode-project-skills", agent, artifactKind: "skill", scope: "project",
    pathPatterns: ["${DIR}/.claude/skills/*/SKILL.md", "${DIR}/.agents/skills/*/SKILL.md", "${DIR}/.opencode/skills/*/SKILL.md"],
    discovery: "walk_up_to_fs_root", loadTiming: "metadata_eager_body_lazy", merge: "later_registration",
    orderKey: 51, source: SKILLS,
  },
  {
    id: "opencode-global-agents", agent, artifactKind: "subagent", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/agents/*.md"], discovery: "glob", loadTiming: "metadata_eager_body_lazy",
    merge: "deep_merge", orderKey: 60, source: AGENTS,
  },
  {
    id: "opencode-project-agents", agent, artifactKind: "subagent", scope: "project",
    pathPatterns: ["${DIR}/.opencode/agents/*.md"], discovery: "walk_up_to_fs_root",
    loadTiming: "metadata_eager_body_lazy", merge: "deep_merge", orderKey: 61, source: AGENTS,
  },
  {
    id: "opencode-subdirectory-instructions", agent, artifactKind: "instructions", scope: "directory",
    pathPatterns: ["${CWD}/**/AGENTS.md"], discovery: "subtree_lazy", subtree: "lazy",
    loadTiming: "lazy_on_file_access", merge: "concat", orderKey: 90,
    note: "subdirectories below cwd are not walked; OpenCode loads their AGENTS.md when a file there is read or listed",
    source: RULES,
  },
];

export const OPENCODE_LOAD_SPEC: AgentLoadSpec = {
  agent,
  label: "OpenCode",
  configHome: { env: [], default: "${HOME}/.config/opencode" },
  rules,
};
