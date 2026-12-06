# Agent instruction and config load rules (checked 2026-12-06)

## Agent instruction and config load map, as of 2026-12-06

Three things changed since mid-2026 and affect the schema directly:
- **Cursor is now Grok Build.** cursor.com/docs/* now redirects with a 308 to docs.grok.com/build/...
- **Gemini CLI was replaced by Antigravity CLI** on 2026-06-18.
- **VS Code now runs several "harnesses"** (Copilot, Local, Claude, Codex), and each one has its own discovery rules.

Tags: [V] means I checked it in a source fetched today. [I] means inference or recall I did not re-check.

---

### 1. Claude Code

| Artifact | Path pattern | Scope | Precedence / merge | Eager / lazy | Limits |
|---|---|---|---|---|---|
| Managed CLAUDE.md | macOS `/Library/Application Support/ClaudeCode/CLAUDE.md`; Linux `/etc/claude-code/CLAUDE.md`; Win `C:\Program Files\ClaudeCode\CLAUDE.md`; or the `claudeMd` key in managed settings [V1] | managed | Loads first. `claudeMdExcludes` cannot exclude it [V1] | eager | — |
| User | `~/.claude/CLAUDE.md`, `~/.claude/rules/**/*.md` [V1] | user | concatenated | eager (rules with `paths:` load lazily) | — |
| Project + ancestors | `CLAUDE.md` or `.claude/CLAUDE.md`, plus `CLAUDE.local.md`, in the cwd and **every parent dir** [V1] | project/local | **Concatenated**, ordered from filesystem root down to cwd. In each dir, `CLAUDE.local.md` is appended after `CLAUDE.md` [V1] | eager at launch | Files over 4 MiB are skipped [V1] |
| Subdirectory | `<sub>/CLAUDE.md`, `<sub>/CLAUDE.local.md`, `<sub>/.claude/rules/` [V1] | dir | appended | **lazy**: loads when Claude reads, writes or edits a file in that subdir [V1] | Per-file cap: content past the cap is cut off with a "read the rest" note. The cap value is not stated [V1] |
| Rules | `.claude/rules/**/*.md`, frontmatter `paths: [globs]` [V1] | project | Without `paths`, same priority as `.claude/CLAUDE.md` | without `paths`: eager; with `paths`: lazy, on a matching file [V1] | — |
| AGENTS.md | `AGENTS.md` and `.claude/AGENTS.md` in cwd and ancestors; in subdirs, lazy [V1] | project | Setting `claude-md-or-agents-md` (the default): AGENTS.md is read **only if no CLAUDE.md, .claude/CLAUDE.md or CLAUDE.local.md exists in the cwd or above**. Other values: `claude-md-and-agents-md`, `claude-md`, `managed-only` [V1] | eager / lazy | `AGENTS.override.md`, `AGENTS.local.md` and `.agents/` are **not read** [V1]. Requires v2.1.277+ |
| Imports | `@path` inside a CLAUDE.md or AGENTS.md; relative paths resolve from the importing file [V1] | — | expanded inline | — | **Max depth 4 hops**. Imports inside code spans or fences are ignored. External imports need a one-time approval [V1] |
| Auto memory | `~/.claude/projects/<proj>/memory/MEMORY.md` [V1] | user × repo | — | eager | First 200 lines or 25 KB [V1] |
| Settings | managed > `--settings` > `.claude/settings.local.json` > `.claude/settings.json` > `~/.claude/settings.json` [V2] | all | Scalar keys: highest scope wins. **Lists merge**, with exceptions such as `fallbackModel` and `availableModels`. Some security keys honor the stricter value from any scope [V2] | eager, hot-reload | Some keys are ignored in project files, e.g. `defaultMode: bypassPermissions` [V2] |
| MCP | local: `~/.claude.json` under the project path; project: `.mcp.json`; user: `~/.claude.json`; plugin; claude.ai connectors; managed `managedMcpServers` [V4] | — | managed > local > project > user > plugin > connectors. **The whole entry wins, no field merge** [V4] | Servers connect at start; tool schemas are deferred until needed [V3] | `${VAR:-default}` expansion [V4] |
| Skills | managed-dir `.claude/skills/`; `~/.claude/skills/`; `.claude/skills/` in cwd and parents up to the repo root; nested `<sub>/.claude/skills` (lazy); `--add-dir`; plugin `<p>/skills` (namespaced) [V5] | — | **Enterprise > personal > project**. Nested skills get a prefix, e.g. `/apps/web:deploy` [V5] | Descriptions eager, body loads on invoke [V5] | description + `when_to_use` truncated at 1,536 chars; after compaction, 5k tokens per skill and 25k total [V5] |
| Commands | `.claude/commands/*.md`, `~/.claude/commands/` [V3] | — | A skill wins over a command with the same name [V5] | invoke | — |
| Subagents | managed > `--agents` > `.claude/agents/` > `~/.claude/agents/` > plugin [V6] | — | Same name: higher priority wins [V6] | Descriptions eager, prompt loads on run. A subagent inherits the CLAUDE.md hierarchy unless `omitClaudeMd: true` [V6] | — |
| Output styles | `.claude/output-styles/`, `~/.claude/output-styles/` [V3] | — | Project beats user on the same name [V3] | Read at startup | — |
| Hooks | `hooks` key in any settings file [V3] | settings scopes | settings merge | event-driven | — |

**Notes**
- `CLAUDE_CONFIG_DIR` relocates `~/.claude` and `~/.claude.json` [V3].
- `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` makes `--add-dir` dirs load their CLAUDE.md and rules (except rules with `paths`) [V1].
- `--setting-sources` can exclude the `project` or `local` layers [V1].
- `claudeMdExcludes` takes absolute-path globs and merges across layers [V1].
- Block-level HTML comments are stripped from CLAUDE.md before injection [V1].
- The project-root CLAUDE.md is re-injected after `/compact`. Nested files reload lazily [V1].

### 2. OpenAI Codex CLI

| Artifact | Path pattern | Scope | Precedence / merge | Eager / lazy | Limits |
|---|---|---|---|---|---|
| Global instructions | `$CODEX_HOME/AGENTS.override.md`, else `$CODEX_HOME/AGENTS.md` (default `~/.codex`) [V7] | user | Only the first non-empty file at this level [V7] | eager | counts toward the cap |
| Project instructions | Each dir from the project root (git root) **down** to cwd: `AGENTS.override.md` > `AGENTS.md` > `project_doc_fallback_filenames` [V7] | project | **At most one file per dir.** Files joined root→cwd with blank lines, so later files win by position [V7] | eager at start; no lazy loading below cwd [V7] | `project_doc_max_bytes` caps the **combined** size, **32 KiB by default**. Empty files are skipped [V7] |
| Root detection | `project_root_markers` (default `.git`; `[]` means cwd only) [V8] | config | — | — | If no root is found, only cwd is checked [V7] |
| Instruction overrides | `model_instructions_file` replaces the built-in instructions; `developer_instructions` is injected as extra developer text [V9] | config | — | eager | — |
| Config | CLI flags / `-c` > project `.codex/config.toml` (walked root→cwd, closest wins) > profile `$CODEX_HOME/<name>.config.toml` > `~/.codex/config.toml` [V8] | — | key-level override | — | Project layers load **only when the project is trusted**. Project files cannot set provider, profile, notify, otel or `openai_base_url` [V8] |
| Managed | `/etc/codex/requirements.toml`, `%ProgramData%\OpenAI\Codex\requirements.toml`, cloud requirements, MDM, legacy `managed_config.toml` [V10] | managed | Requirements constrain values; managed defaults can be changed by the user. **The relative order of managed sources contradicts itself between two official doc versions** [V10] | — | — |
| MCP | `[mcp_servers.<id>]` in config.toml [V9] | user (project when trusted [I]) | config-layer merge | Servers start at launch; 10 s startup and 60 s tool timeouts by default [V9] | `enabled_tools` / `disabled_tools` |
| Skills | REPO: `.agents/skills` in every dir from cwd up to the repo root; USER: `$HOME/.agents/skills`; ADMIN: `/etc/codex/skills`; SYSTEM: bundled [V11] | — | **No merge on duplicate names; both appear.** Toggle with `[[skills.config]]`, where the last matching entry wins [V11] | Name and description eager, body on use [V11] | The skill list uses at most 2% of the context window or 8,000 chars. `skills.max_context_tokens` raises this, up to 10k [V11] |
| Subagents | `[agents.<name>]` with `description` and `config_file` (a TOML layer) [V9] | config | — | Description guides spawning | — |
| Hooks | `~/.codex/hooks.json`, inline `[hooks]`, `<repo>/.codex/hooks.json` [V8] | user / project (trusted) | If one layer has both a file and inline hooks, both load with a warning | event-driven | `additionalContextLimit` 2500 [V9] |

**Notes**
- `CODEX_HOME` relocates the global home [V7][V8].
- Use `codex -c log_dir=...` to audit which files loaded [V7].
- Discovery stops at cwd, so a subdir AGENTS.md below cwd is never read [V7].

### 3. OpenCode

The docs have split into v1 and v2 trees. The v2 pages omit some v1 details.

| Artifact | Path pattern | Scope | Precedence / merge | Eager / lazy | Limits |
|---|---|---|---|---|---|
| Global rules | `~/.config/opencode/AGENTS.md`, else `~/.claude/CLAUDE.md` [V12] | user | Fallback applies only if the global AGENTS.md is absent | eager | — |
| Project rules | Every `AGENTS.md` from the workspace up toward home (or up to the project root when outside home). If a dir has no AGENTS.md, its `CLAUDE.md` is used [V12] | project | **Combined, conflicts not resolved.** Order: global, then nearest to farthest [V12] | eager; **nested dirs below the workspace load lazily** when a file there is read or listed [V12] | — |
| `instructions` key | paths, globs, `~/`, URLs [V12] | config | Appended after AGENTS.md in listed order; merged across configs [V12] | eager | URL fetch has a 5 s timeout |
| Config (v1) | remote `.well-known/opencode` < global `~/.config/opencode/opencode.json` < `OPENCODE_CONFIG` < project `opencode.json` < `.opencode/` dirs < `OPENCODE_CONFIG_CONTENT` < managed dir < macOS MDM plist [V13] | — | **Deep merge, conflicting keys override** [V13] | — | — |
| Config (v2) | global < per-dir `opencode.json(c)` (farthest first) < every `.opencode/opencode.json(c)` < system dir (`/etc/opencode`, `/Library/Application Support/opencode`, `%ProgramData%\opencode`) < managed plist [V14] | — | merge | — | — |
| Skills | global: `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills`; project: `.opencode/skills`, `.claude/skills`, `.agents/skills`, walked up to the filesystem root; plus `skills` config entries [V15] | — | **Skill ID comes from the path. The later registration wins:** built-in → .claude/.agents → global → project .opencode → config [V15] | ID, name and description listed each step; body loads via the `skill` tool [V15] | Permissions: last matching rule wins |
| Agents | `agents` config key; `~/.config/opencode/agents/*.md`; `.opencode/agents/*.md` walked up [V16] | — | Merge in config order: scalars override, maps merge, permissions append [V16] | Modes: primary, subagent, all | — |
| Commands, modes, plugins, tools, themes | `.opencode/{commands,modes,plugins,tools,themes}/`; singular dir names still accepted [V13] | — | — | — | — |
| MCP | `mcp` key in opencode.json [I] | config layers | config merge [I] | — | — |

**Notes**
- `OPENCODE_CONFIG` points at a custom config file [V13].
- `OPENCODE_CONFIG_DIR` adds a directory with `.opencode`-style layout [search, official v1].
- `OPENCODE_DISABLE_PROJECT_CONFIG` skips project AGENTS.md; `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT` skips every CLAUDE.md; `OPENCODE_DISABLE_CLAUDE_CODE` skips CLAUDE.md and `.claude` skills [V12].
- Config values support `{env:X}` and `{file:path}` substitution [V14].

### 4. Cursor, now Grok Build

| Artifact | Path pattern | Scope | Precedence / merge | Eager / lazy | Limits |
|---|---|---|---|---|---|
| Project rules | `.cursor/rules/**/*.mdc`. The Agents Window ignores plain `.md` there; the TUI reads it [V17] | project | merged | Modes: `alwaysApply: true` = always; `globs` = auto-attach on a matching file; `description` only = the agent decides; none = manual `@rule` [V17] | under 500 lines recommended |
| User rules | Settings UI (synced); `~/.cursor/rules` (local, not synced) [search] | user | merged | eager | — |
| Team rules | Dashboard [V17] | org | **Team > Project > User; earlier wins on conflict.** Enforced team rules cannot be disabled [V17] | eager | — |
| AGENTS.md | root + subdirs, combined with parents, more specific wins [V17] | project | combined | [I] lazy for subdirs | — |
| CLAUDE.md / `.claude/rules` | Read as compatibility sources (TUI) [V17] | — | — | — | — |
| `.cursorrules` | Legacy; not mentioned in current docs [I: deprecated] | — | — | — | — |

`@file` mentions inside a rule are references the agent may read. They are **not inlined** [V17].

### 5. Gemini CLI, replaced by Antigravity CLI

| Artifact | Gemini CLI | Antigravity CLI |
|---|---|---|
| Instructions | `~/.gemini/GEMINI.md`, then workspace and ancestor GEMINI.md, then JIT scan of accessed dirs up to the trusted root. **All concatenated** [V18] | workspace `GEMINI.md` and `AGENTS.md`; global `~/.gemini/GEMINI.md` [V19] |
| Rename | `context.fileName` (string or list) [V18][V20] | whether this carries over is unclear [search] |
| Imports | `@./file.md`, relative or absolute; no depth limit documented [V18] | [I] same |
| Settings | defaults < system-defaults.json < `~/.gemini/settings.json` < `.gemini/settings.json` < system `settings.json` < env < CLI [V20] | not documented [V19] |
| MCP | `mcpServers` in settings.json [V20] | `~/.gemini/config/mcp_config.json`; workspace `.agents/mcp_config.json`; `url` becomes `serverUrl` [V19] |
| Skills | `~/.gemini/skills`, `.gemini/skills` | `~/.gemini/skills` or `~/.gemini/antigravity-cli/skills`; **workspace `.agents/skills`** [V19] |
| Commands / extensions | `.gemini/commands/*.toml`, extensions [I] | converted to skills and plugins via `agy plugin import gemini` [V19] |

Gemini CLI env vars: `GEMINI_CLI_HOME`, `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`. The discovery depth limit is `context.discoveryMaxDirs` [V20].

### 6. VS Code / GitHub Copilot

| Artifact | Path pattern | Scope | Precedence / merge | Eager / lazy | Limits |
|---|---|---|---|---|---|
| Repo-wide | `.github/copilot-instructions.md` or root `AGENTS.md` [V21] | project | **No cross-harness precedence; applicable files are combined** [V21] | eager | — |
| Path-specific | `.github/instructions/**/*.instructions.md`, frontmatter `applyTo` (comma globs, relative to the root), `description`, `name` [V21] | project | combined | `applyTo` match is eager per file. `description` lets the Local harness load on demand [V21] | — |
| Nested AGENTS.md | Copilot harness: supported. Local harness: needs `chat.useAgentsMdFile` and `chat.useNestedAgentsMdFiles` (experimental, off by default) [V21] | dir | — | applies to files in its dir | — |
| User | `~/.copilot/copilot-instructions.md`, `~/.copilot/instructions/**/*.instructions.md` [V21][V22] | user | combined | eager | — |
| Organization | Managed on GitHub; Local uses `github.copilot.chat.organizationInstructions.enabled` [V21] | org | — | — | — |
| Claude / Codex harness | Reuse the native Claude and Codex rules above [V21] | — | — | — | — |
| Extra locations | `chat.instructionsFilesLocations` (forwarded to harnesses; not inherited by Copilot CLI) [V21] | — | — | — | — |
| Agents / prompts / skills / MCP | `.github/agents/*.agent.md`, `.github/prompts/*.prompt.md` (legacy, Local only [V23]), `.github/skills`, `.vscode/mcp.json` [I] | — | — | Skills load when relevant or when invoked [V23] | — |

Surface support differs. For example, VS Code Copilot Chat reads AGENTS.md but not CLAUDE.md or GEMINI.md. Copilot CLI reads personal, repo, path-specific and agent files [V22].

---

## Cross-agent model: a minimal schema

```yaml
Agent: { id, version_observed, aliases[] }          # e.g. cursor→grok-build, gemini-cli→antigravity-cli
LoadRule:
  agent_id
  artifact_kind: instructions|rule|memory|settings|mcp|skill|subagent|command|hook|output_style|plugin
  scope: managed|org_remote|system|user|profile|project|project_local|directory|cli|env|session
  path_pattern            # supports ${HOME}, ${CONFIG_HOME}, ${PROJECT_ROOT}, ${CWD}, ${DIR}
  path_root_var           # env that relocates the root: CLAUDE_CONFIG_DIR, CODEX_HOME, GEMINI_CLI_HOME, OPENCODE_CONFIG_DIR
  discovery: fixed|walk_up_to_root|walk_root_to_cwd|walk_up_to_fs_root|subtree_lazy|glob
  root_markers[]          # .git, project_root_markers
  per_dir_selection: all|first_match   # Codex: first_match ordered [override, AGENTS, fallbacks]
  candidates_order[]      # filenames tried per dir
  fallback_of             # e.g. AGENTS.md is used only if no CLAUDE.md exists (Claude), or the reverse (OpenCode)
  load_timing: eager|lazy_on_file_access|lazy_on_invoke|metadata_eager_body_lazy|event
  activation: {always|globs|description|manual|paths_frontmatter}  # Cursor modes, applyTo, paths
  merge: concat|override_key|deep_merge|list_union|whole_entry|namespace_both|first_wins|last_wins
  order_key: int          # position in the concatenation or precedence stack
  conflict_winner: higher_scope|closer_dir|later_registration|earlier_source
  limits: {max_bytes, max_bytes_scope: per_file|combined, max_lines, truncation: skip|cut_with_note|drop_rest, import_max_depth}
  imports: {syntax: "@path", relative_to: importing_file|cwd, inlined: bool}
  gates: [trust_required, approval_required, setting_flag, env_disable]
  overrides: [{kind: env|config_key|cli_flag, name, effect}]
  source: {url, verified: bool, checked_at}
```

These dimensions are what make the problem hard:
- **per-dir selection**: one file per directory (Codex) versus all files concatenated (Claude, Gemini).
- **fallback relationships**: Claude and OpenCode use opposite AGENTS.md/CLAUDE.md fallback rules.
- **load timing**: lazy subtree loading versus eager loading.
- **limit scope**: a combined byte cap versus a per-file cap.
- **conflict winner**: Claude and Codex let the more specific source win; Cursor team rules and Claude skills let the broader scope win.

## Uncertain / changed recently

1. **Cursor → Grok Build** (renamed 2026-11-30, per press reports). Docs now live at docs.grok.com. `.cursorrules` is absent from current docs. Behavior may differ by surface (Agents Window vs TUI) [V17].
2. **Gemini CLI → Antigravity CLI** (2026-06-18). The settings.json schema and `context.fileName` support are unverified. Sources disagree on the MCP path: `~/.antigravity/` vs `~/.gemini/config/` [V19, search].
3. **Codex managed-source order** contradicts itself between developers.openai.com and learn.chatgpt.com [V10]. Project-scope `mcp_servers` is not explicitly confirmed [I].
4. **Claude AGENTS.md support** is new (v2.1.277+) and runs as a built-in plugin, so it can be disabled. The subdirectory per-file byte cap is unspecified [V1].
5. **OpenCode v1 vs v2 docs** differ. v2 adds system-dir and per-dir walk details and drops the remote, custom and inline layers from its page [V13][V14].
6. **VS Code harness split.** The Local harness is deprecated (removal February 2027). Exact paths for agents, skills and MCP files were not re-verified today [V21][I].
7. A community report from April 2026 said `~/.agents/skills` was not being discovered by Codex. I did not check whether that is resolved.

## Sources
- V1 https://code.claude.com/docs/en/memory
- V2 https://code.claude.com/docs/en/settings
- V3 https://code.claude.com/docs/en/claude-directory
- V4 https://code.claude.com/docs/en/mcp
- V5 https://code.claude.com/docs/en/skills
- V6 https://code.claude.com/docs/en/sub-agents
- V7 https://learn.chatgpt.com/docs/agent-configuration/agents-md
- V8 https://learn.chatgpt.com/docs/config-file/config-advanced
- V9 https://learn.chatgpt.com/docs/config-file/config-reference
- V10 https://developers.openai.com/codex/enterprise/managed-configuration , https://learn.chatgpt.com/docs/enterprise/managed-configuration
- V11 https://learn.chatgpt.com/docs/build-skills
- V12 https://opencode.ai/docs/rules/
- V13 https://opencode.ai/v1/docs/config/
- V14 https://opencode.ai/docs/config/
- V15 https://opencode.ai/docs/skills/
- V16 https://opencode.ai/docs/agents/
- V17 https://docs.grok.com/build/agents-window/rules (redirected from cursor.com/docs/context/rules)
- V18 https://geminicli.com/docs/cli/gemini-md/
- V19 https://antigravity.google/docs/cli/gcli-migration
- V20 https://geminicli.com/docs/reference/configuration/
- V21 https://code.visualstudio.com/docs/agents/reference/custom-instructions-reference
- V22 https://docs.github.com/en/copilot/reference/custom-instructions-support
- V23 https://code.visualstudio.com/docs/agent-customization/overview.md
- Rename coverage: https://thenewstack.io/spacex-cursor-grok-build/ ; https://developers.googleblog.com/en/an-important-update-transitioning-gemini-cli-to-antigravity-cli/
