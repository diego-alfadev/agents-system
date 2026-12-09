import { RULES_CHECKED_AT, type AgentLoadSpec, type LoadRule } from "../load-rules";

const AGENTS_MD = { url: "https://learn.chatgpt.com/docs/agent-configuration/agents-md", checkedAt: RULES_CHECKED_AT };
const CONFIG = { url: "https://learn.chatgpt.com/docs/config-file/config-advanced", checkedAt: RULES_CHECKED_AT };
const CONFIG_REFERENCE = { url: "https://learn.chatgpt.com/docs/config-file/config-reference", checkedAt: RULES_CHECKED_AT };
const MANAGED = { url: "https://learn.chatgpt.com/docs/enterprise/managed-configuration", checkedAt: RULES_CHECKED_AT };
const SKILLS = { url: "https://learn.chatgpt.com/docs/build-skills", checkedAt: RULES_CHECKED_AT };

const agent = "codex" as const;
const PROJECT_DOC_LIMIT = { maxBytes: 32 * 1024, scope: "combined", group: "project_doc_max_bytes", label: "32 KiB" } as const;

const rules: LoadRule[] = [
  {
    id: "codex-managed-requirements", agent, artifactKind: "settings", scope: "managed",
    pathPatterns: ["${SYSTEM_ROOT}/etc/codex/requirements.toml"], platforms: ["darwin", "linux"],
    discovery: "fixed", loadTiming: "eager", merge: "override_key", orderKey: 0, source: MANAGED,
  },
  {
    id: "codex-global-instructions", agent, artifactKind: "instructions", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/AGENTS.override.md", "${CONFIG_HOME}/AGENTS.md"], discovery: "fixed",
    perDirSelection: "first_match", skipEmpty: true, loadTiming: "eager", merge: "concat", orderKey: 10,
    limits: PROJECT_DOC_LIMIT, source: AGENTS_MD,
  },
  {
    id: "codex-project-instructions", agent, artifactKind: "instructions", scope: "project",
    pathPatterns: ["${DIR}/AGENTS.override.md", "${DIR}/AGENTS.md"], discovery: "walk_root_to_cwd",
    rootMarkers: [".git"], perDirSelection: "first_match", skipEmpty: true, loadTiming: "eager", merge: "concat",
    orderKey: 20, limits: PROJECT_DOC_LIMIT,
    note: "project root is the nearest .git ancestor; without one only cwd is read",
    source: AGENTS_MD,
  },
  {
    id: "codex-user-config", agent, artifactKind: "settings", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/config.toml"], discovery: "fixed", loadTiming: "eager",
    merge: "override_key", orderKey: 30, source: CONFIG,
  },
  {
    id: "codex-project-config", agent, artifactKind: "settings", scope: "project",
    pathPatterns: ["${DIR}/.codex/config.toml"], discovery: "walk_root_to_cwd", rootMarkers: [".git"],
    loadTiming: "eager", merge: "override_key", orderKey: 31,
    note: "read only for trusted projects; every file from project root to cwd is read and the closest wins per key",
    source: CONFIG,
  },
  {
    id: "codex-user-mcp", agent, artifactKind: "mcp", scope: "user",
    pathPatterns: ["${CONFIG_HOME}/config.toml"], discovery: "fixed", loadTiming: "eager",
    merge: "override_key", orderKey: 40, note: "[mcp_servers.<id>] tables", source: CONFIG_REFERENCE,
  },
  {
    id: "codex-admin-skills", agent, artifactKind: "skill", scope: "managed",
    pathPatterns: ["${SYSTEM_ROOT}/etc/codex/skills/*/SKILL.md"], platforms: ["darwin", "linux"], discovery: "glob",
    loadTiming: "metadata_eager_body_lazy", merge: "namespace_both", orderKey: 50, source: SKILLS,
  },
  {
    id: "codex-user-skills", agent, artifactKind: "skill", scope: "user",
    pathPatterns: ["${HOME}/.agents/skills/*/SKILL.md"], discovery: "glob",
    loadTiming: "metadata_eager_body_lazy", merge: "namespace_both", orderKey: 51, source: SKILLS,
  },
  {
    id: "codex-repo-skills", agent, artifactKind: "skill", scope: "project",
    pathPatterns: ["${DIR}/.agents/skills/*/SKILL.md"], discovery: "walk_up_to_project_root",
    loadTiming: "metadata_eager_body_lazy", merge: "namespace_both", orderKey: 52, source: SKILLS,
  },
  {
    id: "codex-subdirectory-instructions", agent, artifactKind: "instructions", scope: "directory",
    pathPatterns: ["${CWD}/**/AGENTS.md"], discovery: "subtree_lazy", subtree: "ignored",
    loadTiming: "eager", merge: "concat", orderKey: 90,
    note: "Codex discovery stops at cwd; AGENTS.md below cwd is never read", source: AGENTS_MD,
  },
];

export const CODEX_LOAD_SPEC: AgentLoadSpec = {
  agent,
  label: "Codex",
  configHome: { env: ["CODEX_HOME"], default: "${HOME}/.codex" },
  rules,
};
