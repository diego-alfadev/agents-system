# Gentlesmith → Gentle AI value proposition

## Pitch

Gentlesmith is a profile workbench alongside Gentle AI: identify the parts of an agent harness, personalize behavior, review the result, and deploy one supported target without forking Gentle AI's infrastructure.

Gentle AI owns agent installation, orchestration, SDD/ODD, tools, MCP, skills, memory, and its own managed regions. Gentlesmith owns the user's portable persona/rules/environment composition and its own target binding. It must not silently take ownership of Gentle AI resources.

## Current beta contract

1. `gentlesmith scan` finds candidate sources and capabilities.
2. `gentlesmith import <name>` creates an isolated Profile v1 manifest and artifacts.
3. `gentlesmith v1 inspect` and `gentlesmith export --profile <manifest.yaml>` support review and sharing.
4. `gentlesmith v1 preview --profile <manifest.yaml> --target <installed-target> --json` returns conflicts, an intent hash, and an exact next action.
5. An explicitly authorized, hash-bound `gentlesmith v1 apply` updates only one enabled `managed-block` or `prepend` target, with backup and recovery.

A foreign manager's region is preserved unless a separate, evidence-bound reconciliation operation proves it stale. The Gentle AI `persona: custom` orphan case uses `coach migrate/rollback`; ordinary Profile v1 apply does not generalize deletion authority.

## Boundary and opportunity

| Gentle AI owns | Gentlesmith owns |
|---|---|
| Agent/runtime installation | Portable Profile v1 composition |
| SDD/ODD and orchestration | User persona, rules, and environment references |
| MCP, hooks, plugins, skills, memory | Capability declarations and reviewable exports |
| Its managed regions and update lifecycle | Its own managed target region and preview-linked transaction |

This addresses users who want Gentle AI's infrastructure **and** precise personal control without manually untangling instruction files. The early beta intentionally favors a narrow, provable deployment contract over broad adapter coverage.

## Not yet supported

- No public beta deployment for per-fragment or OpenCode targets. Read-only inspection/export may still describe them.
- No root `sync --apply`, root `apply --apply`, `target set-profile`, or `target purge` deployment shortcut.
- No universal reconciler, marketplace, or hidden TUI/plugin bridge.

## Companion integration path

Start as an independent, Gentle AI-aware CLI. Later integration can expose Gentlesmith's reviewable preview and explicit apply without transferring ownership of Gentle AI's runtime. Any deeper OpenCode or TUI path requires its own preview-linked transaction and a separately reviewed contract.
