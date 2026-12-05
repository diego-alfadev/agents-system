# gentlesmith — Agent Context

## Product Direction

gentlesmith is a preview-first customization layer for AI coding agents. The current beta imports a modular Profile v1 draft and applies one installed target through a reviewed, hash-bound plan.

It is gentle-ai-first but dependency-optional:

```text
gentle-ai    -> runtime, orchestration, SDD, tools, MCP, installation
gentlesmith  -> persona, rules, env, profile composition, target binding
```

The beta happy path is `scan → import → init/target list → status/inspect → v1 preview → v1 apply` for one installed, enabled `managed-block` or `prepend` target. Follow the README Quickstart for current commands and review `conflicts` and `previewHash` before any apply. Keep unsupported adapter modes review-only.

Do not deploy through root `sync --apply`, root `apply --apply`, `target set-profile`, or `target purge`: those paths are retired. `sync` remains a dry-run preview for legacy export; `coach migrate/rollback` remains a separate reviewed reconciliation flow.

`init` is deterministic bootstrap only.

## Architecture

Package assets:

- `fragments/` — built-in markdown fragments
- `profiles/` — built-in YAML recipes
- `targets/` — built-in target templates
- `presets/` — built-in bundles

Runtime state:

- `~/.gentlesmith/fragments-local/`
- `~/.gentlesmith/profiles/`
- `~/.gentlesmith/targets/`
- `~/.gentlesmith/state.yaml`

Never write user-specific machine state into package built-ins.

## Discovery

`bin/discovery.ts` owns the internal `DiscoverySnapshot`.

Discovery detects:

- gentle-ai
- OpenCode/Codex/Claude/Gemini/Cursor
- Engram
- Context7
- SDD/GGA
- known skill roots

Do not reintroduce a user-facing `gentlesmith gentle` namespace. Discovery should happen under the hood.

## OpenCode

gentlesmith may create/update only:

```text
agent.gentlesmith-*
```

Do not modify:

- `gentle-orchestrator`
- `sdd-*`
- `sdd-orchestrator-*`

OpenCode writes must be safe: parse first, write temp, rename, and fail without partial writes when JSON is malformed.

## Skills

gentlesmith does not build skills.

It may discover, list, reference, toggle, or install existing/package skills. If a user wants to create a skill, point them to gentle-ai or a dedicated skill builder.

## Verification

Use:

```bash
bun run typecheck
GENTLESMITH_HOME=/tmp/gentlesmith-smoke bun run bin/distribute.ts init
GENTLESMITH_HOME=/tmp/gentlesmith-smoke bun run bin/distribute.ts sync
```

Do not run builds unless explicitly asked. Do not commit or push unless explicitly asked.
