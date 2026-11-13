# gentlesmith

`gentlesmith` is the profile forge for AI coding agents.

It composes reusable fragments — persona, rules, workflows, environment hints, and integrations — into local agent profiles you can apply to Codex, Claude, Cursor, OpenCode, Gemini/Antigravity, and other targets.

It is designed to work **with gentle-ai** by default, but it does not require gentle-ai to run.

## Why it exists

AI agents are easy to install. They are harder to make yours.

gentle-ai owns the infrastructure layer: orchestration, SDD, Engram, MCP tools, model profiles, and agent setup.

gentlesmith owns the user-behavior layer:

- how your agent communicates
- which rules it follows
- what local environment assumptions it can use
- which fragments compose each profile
- which profile gets applied to which agent target
- which profiles should be selectable in OpenCode

## Quickstart

```bash
# beta install
bun add -g gentlesmith@beta
# or
pnpm add -g gentlesmith@beta

# scan your local harness first
gentlesmith scan

# get a cleanup plan for your current agent setup
gentlesmith coach cleanup

# ask one of your installed agents to turn that scan into a proposal
gentlesmith coach cleanup --engine codex

# interview the user and write an isolated assessment bundle
gentlesmith coach assess

# create a neutral draft from the recommended scanned source
gentlesmith import jarvis

# or use the guided cockpit
gentlesmith browse
```

The first-run experience should not require memorizing a long command. `scan` is read-only: it detects personal/system instruction files, generated Gentlesmith output, project overlays, and known MCP/plugin/hook/agent capabilities before you decide what to import.

Skill discovery also preserves external provenance where it is known. For example, skills registered by gentle-ai's Agent Builder are shown as externally managed seeds rather than silently becoming Gentlesmith-owned artifacts.

By default, `import` stays target-neutral: it modularizes your source into a portable profile without choosing Codex, Claude, OpenCode, Gemini, or any other target. Pass `--target <name>` only when you intentionally want to pull target-specific detected capabilities into that draft.

When multiple personal/system instruction files exist, Gentlesmith does not treat any agent as the canonical master. `scan` ranks one safe starter source for convenience, but you can import any source explicitly with `gentlesmith import jarvis --source <path>`.

Use `gentlesmith coach cleanup` when you want a readable cleanup plan before importing. It summarizes source-of-truth candidates, generated outputs to avoid, target-specific capabilities, risks, and next commands. Add `--prompt` to print a handoff prompt, or `--out cleanup.md` to write a reviewable handoff file.

Gentlesmith can also invoke an installed agent as its generation engine:

```bash
gentlesmith coach cleanup --engines
gentlesmith coach cleanup --engine codex
gentlesmith coach cleanup --engine claude --out cleanup-proposal.md
```

Supported engines are Codex, Claude Code, Gemini CLI, and OpenCode. The engine receives the deterministic scan brief and returns a proposal only; Gentlesmith does not apply profile changes. Codex, Claude Code, and Gemini CLI are launched in read-only/plan modes. OpenCode is currently protected by the read-only prompt and its normal permission policy because its CLI does not expose an equivalent plan-mode flag.

For a goal-directed review, use `gentlesmith coach assess`. It asks what you believe exists, what outcome you want, what must be preserved, and whether profile suggestions are actually useful. The scan, exact prompt, proposal, and run metadata are written into a new `.gentlesmith-assessments/<timestamp>/` bundle. Nothing is applied to the live harness.

After turning an assessment into a reviewed profile draft, migrate **one target at a time**:

```bash
gentlesmith coach migrate --from <draft-directory> --target codex
gentlesmith coach migrate --from <draft-directory> --target codex --apply
gentlesmith coach rollback --transaction <transaction-id>
gentlesmith coach rollback --transaction <transaction-id> --apply
```

Migration is preview-first. Apply verifies that the live source has not changed since the draft was created, writes an integrity-checked backup under `~/.gentlesmith/backups/profile-migrations/`, and records a transaction. Rollback also previews by default and refuses to overwrite changes made after the migration.

Successful bundles also contain `assessment.json`, which separates confirmed facts, interpretations, proposed actions, and missing evidence. Gentlesmith runs deterministic checks over this structure and surfaces contradictions such as claiming a rendered preview is live, asserting an unsupported persona owner, proposing an apply command before per-target review, or inventing an adapter configuration key.

When the selected CLI exposes structured events, `agent-activity.json` records a privacy-safe trace of steps and tool names. It deliberately excludes tool arguments, tool results, file contents, and private reasoning.

Choose an engine or model when cost/quality matters:

```bash
gentlesmith engine configure
gentlesmith engine status
gentlesmith coach assess --engine codex
gentlesmith coach assess --engine codex --model <model>
gentlesmith coach assess --from <failed-bundle> --engine gemini --timeout 180
```

Assisted operations require an explicit model, either through flags or the saved engine profile in `~/.gentlesmith/engine.yaml`. Gentlesmith never treats an unknown implicit model as an auditable assessment engine. Economical profiles remain available, but are marked `low-confidence` and stay proposal-only.

Offline operations such as scan, browse, inspect, validate, render, preview, import, and export do not require an installed generation engine.

Duration is recorded for every engine. Token counts remain optional metadata because installed-agent CLIs expose usage inconsistently; Gentlesmith does not fabricate estimates.

If you already know which personal agent instructions file you want to modularize, you can use the lower-level command directly:

```bash
gentlesmith forge --from-agents ~/.codex/AGENTS.md --out .gentlesmith-v1-draft --name jarvis-draft
```

`forge --from-agents` is intended first for **personal/system agent instructions** — the kind of file edited by an agent setup tool — not as a promise that project-level `AGENTS.md` overlays are fully modeled yet. It does **not** silently rewrite your agents. It creates a reviewable Profile v1 bundle with named artifacts, privacy checks, capabilities, and a safe next-step ladder.

Canonical safe flow:

```bash
gentlesmith import jarvis
gentlesmith v1 inspect --profile .gentlesmith-v1-draft-jarvis/gentlesmith.profile.yaml
gentlesmith export --profile .gentlesmith-v1-draft-jarvis/gentlesmith.profile.yaml
gentlesmith export --profile .gentlesmith-v1-draft-jarvis/gentlesmith.profile.yaml --public # optional share check
gentlesmith target add codex                                                     # if needed
gentlesmith target set-profile codex .gentlesmith-v1-draft-jarvis/gentlesmith.profile.yaml
gentlesmith sync --target codex                                                  # preview only
gentlesmith sync --target codex --apply                                          # write after review
gentlesmith status                                                               # verify bindings
```

Classic forge is still available when you want an agent-assisted draft from scratch:

```bash
gentlesmith forge debugger
```

Or use the cockpit:

```bash
gentlesmith browse
```

Recommended flow in Browse:

```text
Forge profile draft
Review latest bundle
Align agent setup (one reviewed target at a time, with rollback)
Export / review profile
Preview / apply profile switch
```

`Align agent setup` can now run the complete safe path from the TUI: choose the existing profile that should become the source of truth, answer a short intent interview, let the configured local agent assess the detected harness, generate an isolated reviewable draft, and then validate one target. Generation never applies live changes; failed attempts remain available as assessment bundles for diagnosis.

Development from a local checkout remains possible with `bun link`, but the normal beta install is the package above.

Use `gentlesmith --version --json` to identify the package actually executing: package name/version, canonical package and entrypoint paths, and `entrypointSha256`. The hash fingerprints only that entrypoint, not the complete package or its dependencies; `sourceRevision: "unknown"` means no source revision is attested. Equal versions do not prove equal bytes. Use the same installation's `gentlesmith --help` for its command surface; full distributable parity requires a separately captured archive hash and payload comparison.

## 5-minute model

- **Profile** — a named agent behavior, e.g. `debugger`.
- **Profile parts** — compact persona/rules/env pieces included by the profile.
- **Capabilities** — MCPs, tools, commands, hooks, memory providers, env refs, and local path requirements tracked by the profile.
- **Status** — current target/agent/profile bindings and sync state.
- **Preview** — default mode; shows what would change and writes review files under `~/.gentlesmith/.last-rendered`.
- **Apply** — only happens with `--apply`.
- **Export** — a review/share package for one profile.

## Safety model

- No command writes final agent config files unless you pass `--apply` or explicitly confirm in the TUI.
- Gentlesmith writes only managed overlay markers or `agent.gentlesmith-*` OpenCode entries.
- `apply <profile>` previews by default; `apply <profile> --apply` writes the switch.
- Coach migrations are one-target transactions with stale-source checks, durable backups, and guarded rollback.
- Switch back with another profile: `gentlesmith apply jarvis --apply`.
- Legacy cleanup is reversible: move `~/.gentlesmith` aside as a backup only from Troubleshooting/Legacy installs.

## Core model

```text
package assets                 runtime state
--------------                 -------------
fragments/                     ~/.gentlesmith/fragments-local/
profiles/                      ~/.gentlesmith/profiles/
targets/                       ~/.gentlesmith/targets/
presets/                       ~/.gentlesmith/presets/
```

Built-ins live in the installed package. Personal machine state lives in `~/.gentlesmith`.

Gentlesmith is multi-profile by design:

- you can forge many local profiles
- targets choose which profile they render
- `sync` applies the profiles currently bound to installed targets
- `apply <profile>` switches enabled targets to a profile, with preview by default
- a profile can be exported, catalogued, or used for sub-agents/framework agents without ever being synced into your main local agents

## Commands

Primary:

| Command | Purpose |
|---|---|
| `gentlesmith scan` | Read-only detection of importable agent instruction sources |
| `gentlesmith import [name]` | Create a Profile v1 draft from the safest scanned source |
| `gentlesmith browse` | Guided cockpit for forge/review/export/apply |
| `gentlesmith forge --from-agents <file>` | Modularize existing personal/system agent instructions into Profile v1 |
| `gentlesmith forge [name]` | Create a reviewable profile draft bundle |
| `gentlesmith export --profile <profile>` | Review/share a profile package; add `--public` to enforce public portability |
| `gentlesmith apply <profile>` | Preview a profile switch; writes only with `--apply` |
| `gentlesmith status` | Show target/agent/profile bindings and sync state |

Advanced:

| Command | Purpose |
|---|---|
| `gentlesmith patch` | Create a profile patch bundle from a skill/idea/markdown |
| `gentlesmith sync [--apply]` | Render current low-level target bindings |
| `gentlesmith v1 ...` | Experimental Profile v1 assimilate/inspect/render tools |
| `gentlesmith init` | Deterministic runtime bootstrap only |
| `gentlesmith target ...` | Manage installed target definitions |
| `gentlesmith preset ...` | Apply fragment bundles |
| `gentlesmith skills ...` | Discover/list/reference/install skills explicitly |
| `gentlesmith migrate` | Explicit legacy local-state import |
| `gentlesmith update` | Update a git-clone install |

## Apply vs sync vs targets

`targets` are low-level bindings: “render profile X into destination Y”.

Most users should not need to think about them every day:

```bash
gentlesmith status                  # inspect current bindings
gentlesmith apply debugger          # preview switch to debugger/debugger
gentlesmith apply debugger --apply  # write target bindings and rendered outputs
gentlesmith status                  # verify active bindings
gentlesmith apply jarvis --apply    # switch back
```

By default, `apply` previews switching enabled targets. For OpenCode, that means Gentlesmith registers local profiles as selectable primary agents and sets `default_agent` to the selected profile.

Use explicit targets when needed:

```bash
gentlesmith apply debugger --target codex
gentlesmith apply debugger --target opencode --apply # set OpenCode default_agent
gentlesmith sync --target codex                      # render only one target
gentlesmith target set-profile codex debugger  # low-level binding
```

`sync` always means: render the profiles currently bound to installed targets. It does not choose a new profile for you.

## Discovery

gentlesmith builds an internal `DiscoverySnapshot` under the hood. It detects:

- gentle-ai
- OpenCode
- Codex / Claude / Gemini / Cursor configs
- Engram
- Context7 MCP
- SDD/GGA skills
- installed skills in known roots

Discovery drives recommended fragments, targets, and skill references. There is no separate public `gentlesmith gentle` namespace.

## Profile v1 experimental foundation

Profile v1 is the portable profile foundation:

```text
gentlesmith.profile.yaml -> artifacts/*.md -> ResourceGraph -> target adapters
```

It keeps artifacts neutral and moves target-specific behavior into adapters/overrides.

Try the current Profile v1 flow:

```bash
gentlesmith forge --from-agents AGENTS.md --out .gentlesmith-v1-draft --name jarvis-draft
gentlesmith v1 inspect --profile .gentlesmith-v1-draft/gentlesmith.profile.yaml
gentlesmith export --profile .gentlesmith-v1-draft/gentlesmith.profile.yaml
gentlesmith target set-profile codex .gentlesmith-v1-draft/gentlesmith.profile.yaml
gentlesmith sync --target codex
```

You can also launch this from `gentlesmith browse` → “Modularize AGENTS.md into Profile v1 draft”.

See `PROFILE_V1.md` for the manifest, artifact frontmatter, privacy, exposure, and adapter model.

## gentle-ai bridge status

Gentlesmith is bridge-ready, not bridge-dependent.

Today:

- `forge`/`patch` produce self-contained bundles.
- You can hand `handoff.md` to any coding agent manually.
- If gentle-ai is detected, forge includes `sources/gentle-ai-bridge.md` explaining the current boundary.

Not implemented yet:

- no hidden gentle-ai plugin transport
- no TUI tunneling into gentle-ai
- no assumption that gentle-ai owns Gentlesmith state

That keeps Gentlesmith usable standalone while leaving a clean path for a future gentle-ai TUI/plugin integration.

See `GENTLE_AI_VALUE_PROPOSITION.md` for the integration proposal.

For a short teammate/maintainer walkthrough, see `DEMO.md`.

## Forge

Default `forge` is guided and LLM-first. It starts with a short intent interview, then prepares a self-contained Workbench bundle with:

- profile kind (`developer`, `domain`, `blank`, or `subagent`)
- selected base/preset/fragments
- detected tools and agents
- recommended integration fragments
- reusable env baseline when available
- local skill roots and L0-L3 skill incorporation guidance
- gentle-ai bridge-readiness notes when gentle-ai is detected
- exact files the LLM should propose writing under `~/.gentlesmith`

Examples:

```bash
gentlesmith forge debugger                  # guided interview (default)
gentlesmith forge --from-agents AGENTS.md     # modularize an existing agent bible
gentlesmith forge trader --blank            # purist blank canvas
gentlesmith forge reviewer --custom         # preset first, fragments after
gentlesmith forge mastra-worker --quick --kind subagent
gentlesmith forge trading --open-with codex # optional: launch handoff directly
```


Forge modes:

| Mode | Command | Use when |
|---|---|---|
| Guided | `gentlesmith forge trader` | You want Gentlesmith to clarify kind/env/skills before composing. |
| Blank | `gentlesmith forge trader --blank` | You want a clean canvas and agent-led fragment construction. |
| Custom | `gentlesmith forge trader --custom` | You want to choose base preset and toggle fragments. |
| Quick | `gentlesmith forge trader --quick` | You want a non-interactive draft for scripts/power users. |

Discovery snapshots are cached under `~/.gentlesmith/discovery/` (`snapshot.md`, `tools.json`, `agents.json`, `skills.json`). Forge bundles include them as context; env/toolchain/skills stay reviewable unless selected by the mode/interview.

Env behavior:

- default `--env inherit` preserves useful `env/*` fragments from an existing local profile when forging variants
- `--env-from <profile>` chooses the profile that provides that baseline
- `--env agnostic` keeps the forged profile portable for orchestrators, sub-agents, framework agents, or catalogued exports

Default forge writes under:

```text
~/.gentlesmith/forges/<timestamp-profile>/
├── handoff.md
├── context.json
├── README.md
└── sources/
```

Manual deterministic fallback:

```bash
gentlesmith forge --manual
```

## Golden use: patch a profile safely

Use this when you want to add a behavior tweak without risking your current agent setup.

Example: adapt an installed skill such as `grill-me` into a lighter profile behavior.

Guided bundle flow:

```bash
gentlesmith patch --profile yourname --from-skill grill-me --level adapted
```

This writes:

```text
~/.gentlesmith/patches/<timestamp-slug>/
├── handoff.md
├── context.json
├── README.md
└── sources/
```

Give `handoff.md` to your agent. It contains enough Gentlesmith context to propose/write runtime-local fragments and profile edits without needing the repo cloned.

Manual flow:

```bash
# 1. Discover what exists
gentlesmith skills discover

# 2. Create or edit a small local fragment
# ~/.gentlesmith/fragments-local/persona/learning-coach.md

# 3. Add that fragment to the profile
# ~/.gentlesmith/profiles/yourname.yaml

# 4. Preview and export before applying
gentlesmith sync
gentlesmith export --profile yourname

# 5. Apply only after reviewing summary.md and diffs/
gentlesmith sync --apply
```

Rule of thumb:

- Put durable behavior in a fragment, not directly in generated `AGENTS.md` output.
- Keep installed skills as references/capabilities; adapt only the small behavioral essence into persona/rules.
- Prefer local fragments for machine/user-specific taste.
- Use `export` whenever a change affects an existing profile.

## Catalogued exports

`export` is not only for your active local targets. It writes a reviewable profile package that can be shared, compared, or used as the seed for future catalog/marketplace workflows.

```bash
gentlesmith export --profile yourname
gentlesmith export --profile debugger --out /tmp/debugger-export
```

Each export includes:

- `catalog.json` — machine-readable export metadata
- `profile.yaml` / `profile.json` — the profile spec
- `source-fragments/` — copied source fragments used by the profile
- `rendered/` and `diffs/` — only when installed targets bind to that profile
- `summary.md` and `CHANGELOG.md` — human review files

If no installed target currently uses the profile, export still succeeds. That is intentional: profiles can be specs for sub-agents, orchestrators, framework agents, or future target binding.

## OpenCode profiles

When the OpenCode target is installed, Gentlesmith syncs local profiles as selectable primary agents:

```text
agent.gentlesmith-diego
agent.gentlesmith-reviewer
agent.gentlesmith-surgical
```

`gentlesmith apply debugger --apply` also sets:

```json
{
  "default_agent": "gentlesmith-debugger"
}
```

This follows gentle-ai's OpenCode direction: profiles should appear in OpenCode without the user memorizing a separate registration step.

gentlesmith only owns `agent.gentlesmith-*` keys and `default_agent` when it points to a `gentlesmith-*` agent in `~/.config/opencode/opencode.json`.

It must not modify gentle-ai-owned keys such as:

- `gentle-orchestrator`
- `sdd-*`
- `sdd-orchestrator-*`

## Skills

gentlesmith does **not** build skills.

It discovers and references installed/global skills from known roots such as:

- `~/.config/opencode/skills`
- `~/.codex/skills`
- `~/.claude/skills`
- `~/.agents/skills`

Use gentle-ai or an external skill builder/installer to create skills, then use gentlesmith to reference or toggle them in profiles.

Forge bundles include `sources/skills-discovery.md`, which lists installed skills found in known roots and reminds the receiving agent how to apply L0-L3 skill semantics.

### Four ways to use a skill

Keep the default profile lean. Add only the amount of behavior you actually want:

| Level | Use | Good for |
|---|---|---|
| Install-only | Discover it; invoke it manually when needed. | Large/specialized skills |
| Reference | Add compact local `references/<slug>` when-to-use guidance for an installed/external skill. | `think-through`-style skill for new projects, paradigm shifts, or rabbit-hole risk |
| Adapted fragment | Extract a short behavior block into persona/rules/workflows. | Light `grill-me` behavior in `persona/learning-coach` |
| Embedded rule/persona | Make it part of the base contract. | Jarvis-style no-yes-man judgment |

Default Gentlesmith built-ins are intentionally low-intrusion. Richer behavior should be opt-in through fragments or local profiles.

For now, `skills:` stays a simple metadata/package list. Do not use structured skill objects yet; put durable when-to-use behavior in local `references/` fragments.

Do not vendor third-party skills into Gentlesmith built-ins. Install/reference them from upstream instead, for example:

```bash
npx skills add https://github.com/neonwatty/claude-interview-skills/ --skill think-through
```

## Coexistence with gentle-ai

gentlesmith writes only its own managed overlay markers:

```html
<!-- gentle-ai-overlay:gentlesmith -->
...
<!-- /gentle-ai-overlay:gentlesmith -->
```

For per-fragment targets it writes files containing:

```html
<!-- gentle-ai-overlay:gentlesmith fragment=<ref> -->
```

It does not edit unrelated gentle-ai blocks.

## Status

Pre-release. No compatibility promises yet. The priority is product clarity and a clean forge-first runtime.

## Import planning safety

Import planning reads the selected source without creating a draft. Before creating the draft, the writer rechecks the source identity and content hash, validates every planned output hash, and refuses existing output files. It captures validated output values before asynchronous checks so later caller edits cannot replace those bytes. This is create-only draft generation, not an atomic multi-file transaction.

Managed-region import uses the shared marker parser: recognized Gentle AI, Gentlesmith and Synaptic blocks are excluded from the draft, while surrounding human content and unknown markers are preserved. Exclusions are reported; the source is never edited. Malformed managed markers block draft creation even with `--force`. Scan reports their classification without recommending them. `--force` does not turn managed blocks back into source content; it grants no permission to remove them from the original file.

Generated sources require the exact `--ownership-override <claim-id>@<sha256>` reported by import and an explicit `--override-reason`. Review the source and rerun with those flags; `--force` is rejected. Successful authorization records a private create-only receipt under the runtime `audit/ownership-overrides/` directory. `--dry-run` validates the authorization but writes neither a receipt nor a draft. The receipt records authorization, not successful deployment; draft creation can still fail afterwards. Managed blocks remain excluded and the source is never modified. These flags cannot authorize sync/apply.

## Target registration

New target definitions created by `target add` or `init` receive resource-scoped registration. Existing definitions are preserved byte-for-byte and are not silently registered. Use `gentlesmith target adopt <name>` to review the exact definition and the returned hash-bound apply action; adoption records permission for future profile-scalar binding only, without editing target YAML or agent instructions. The returned `target adopt-rollback` action previews and restores the prior registration. Source drift, substituted resources and ambiguous confirmation flags are refused. Local integrity seals are not signatures, historical ownership proof, or protection against another process running as the same user.

### Interrupted target creation

An interrupted creation can leave a definition without registration. This does not grant deployment authority.

- Creation errors retain the original cause and show a runtime-bound `target adopt` review command.
- Retrying `target add` or `init` preserves the definition and reports missing registration; it does not adopt it silently.
- Review the adoption preview, then explicitly confirm its hash. Registration recovery does not rewrite target YAML or agent instructions.

Registered targets retain the normal retry behavior. Creation is not an atomic multi-file transaction.

## Preview-linked target lifecycle

For an **installed, enabled managed-block/prepend target**, use the preview-linked apply path rather than rebinding the target manually:

```bash
gentlesmith v1 preview --profile .gentlesmith-v1-draft/gentlesmith.profile.yaml --target codex --json
gentlesmith v1 apply --profile .gentlesmith-v1-draft/gentlesmith.profile.yaml --target codex --preview-hash <hash-from-preview> --apply
```

Preview is read-only. The hash binds the manifest, referenced artifact bytes, installed target definition, destination bytes or absence, and intended output. Apply rechecks ownership and those inputs, then backs up the target and destination before atomically replacing each file. It revalidates source, target, and destination immediately before each rename and checks its writes afterward. This is **not** a two-file atomic filesystem operation or a filesystem compare-and-swap against non-cooperating writers: another process can still change a file between the final check and rename. Do not run other writers against these files concurrently.

If the second step fails, Gentlesmith independently attempts to compensate both resources. After a crash or incomplete compensation, it retains a sealed transaction journal and exact backups under `$GENTLESMITH_HOME/transactions/profile-v1/<target>/` and refuses another apply for that target. Inspect the files, then run `gentlesmith v1 recover --target <target> --apply`. Recovery verifies the journal/backup hashes and current regular-file identities, restores only resources still matching the transaction's intended bytes or their original bytes, and leaves third-party changes untouched. It retains evidence and fails if verification or any restoration fails; resolve those changes manually before retrying recovery. After recovery, preview again for a new hash.

### Undo one completed deployment

Select the original completed apply's preview hash explicitly; undo never chooses the latest transaction:

```bash
gentlesmith v1 undo codex --transaction <original-preview-hash> --json
gentlesmith v1 undo codex --transaction <original-preview-hash> --apply --expect-undo-sha <undo-hash-from-preview> --json
```

The distinct persisted undo preview binds that transaction, verified backups, current identities/registration and fresh manager evidence. This beta supports the existing managed-block/prepend adapters at recognized global or current-workspace instruction paths. Undo restores exact prior destination bytes/mode (or removes only the verified transaction-created destination when originally absent), exact prior target YAML bytes and registration for the proved restored inode. It does not grant general rewrite or external deletion permission. Sources, canonical parents, bytes, inodes, registration and manager evidence are rechecked under the shared lock and at the destination write boundary.

Backups and forward/undo receipts remain under `transactions/profile-v1/completed/<target>-<original-preview-hash>/`. Repeating the exact undo validates the restored state before reporting unchanged; the old forward apply receipt cannot replay afterward. Drift, tampering, unsupported paths and incomplete undo fail closed. An interrupted completed undo retains evidence for inspection and has no automatic resume in this beta; `v1 recover` is only for interrupted forward apply. Coach rollback remains a separate flow. As with forward apply, do not run non-cooperating writers concurrently: final-check-to-rename/unlink is not a filesystem compare-and-swap.

## Deployment failure boundaries

Forward and undo previews publish complete, flushed private records with create-only semantics. Failed preview writes can be retried; existing suspicious records are never replaced to make a retry succeed.

A completed forward receipt ends automatic compensation. If confirming directory durability fails afterward, Gentlesmith returns a nonzero uncertainty error but preserves the coherent applied files, registration, receipt and backups. Retry the exact reviewed apply command to validate its unchanged state; do not run `v1 recover` for a completed operation. Source or destination drift still refuses replay.

Interrupted forward recovery and completed undo remain different operations. Interrupted undo may require manual inspection; these guarantees do not provide multi-file atomicity or a compare-and-swap against non-cooperating writers.

## Check the distributable core

From a development checkout with dependencies already available, run `bun run pack:smoke`. It packs without lifecycle scripts, compares approved source/archive/extracted bytes and executable modes, and checks the extracted CLI identity and help in disposable state. It never updates the global installation or a live harness.

The report explicitly distinguishes included guide/skill assets from core-only coverage. Packaging a skill is not activation; a non-interactive guide check is not an interactive deployment trial. Missing or changed files declared by the package still fail.

This check reuses the checkout's dependencies read-only. It does **not** prove a fresh consumer install or registry integrity; those require a separate installed-consumer rehearsal without `NODE_PATH`. No build, dependency installation or agent invocation is performed by `pack:smoke`.

## Packaged agent-entry skill

The package includes `skills/gentlesmith/SKILL.md` and its local command reference. They teach a compatible agent to recognize customization requests, check its selected Gentlesmith engine, separate diagnosis from edit authority, and require readable preview, consent and rollback before live changes. Ordinary domain work does not activate this workflow.

**Packaged does not mean installed or active.** No Claude Code, OpenCode or Codex skill directory, settings or harness file is modified by this package change. Activation and real-agent journeys are separate steps. The command reference may describe optional operations such as the guide; agents must verify the selected engine supports an operation and stop rather than silently switching installations or bypassing a refusal.

## Review one change interactively

Run `gentlesmith guide --profile <manifest.yaml> --target <installed-name>` in a terminal. The guide uses the same Profile v1 preview, registration, apply and undo operations as the explicit CLI; it does not create a second writer or extend supported target modes. Add `--details` for exact file and evidence views.

The safe default is Cancel. Saving preview bookkeeping, recording an existing configuration, applying a reviewed hash and undoing a completed change are separate choices. The guide shows affected paths and readable instructions before offering apply; ambiguous byte displays require exact review. Interrupted or failed steps may leave already-authorized registration or preview evidence, and cancellation does not pretend to undo earlier completed stages.

Only installed, explicitly enabled `managed-block` and `prepend` targets are supported. Target setup, profile creation, external-region changes and interrupted forward recovery remain separate operations. Non-interactive use exits with status 1 without bootstrapping runtime state. File status is not proof that an agent behaved better.
