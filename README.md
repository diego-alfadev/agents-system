# gentlesmith

`gentlesmith` is the profile forge for AI coding agents.

It composes reusable fragments — persona, rules, workflows, environment hints, and integrations — into portable agent profiles. The current beta deploys only installed `managed-block` and `prepend` targets through Profile v1 preview-linked apply; other adapter modes remain review-only.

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

## Agent entry asset

The package includes [the Gentlesmith skill](skills/gentlesmith/SKILL.md) and its local command reference for profile creation and behavior investigations. They use the existing CLI and its preview/consent/transaction boundaries; they do not add another engine or grant write authority.

**Packaged does not mean activated.** This asset is not automatically installed or registered in Claude Code, OpenCode or Codex. Client activation and real-agent validation remain separate work; an older CLI with the same version string may lack required operations. The skill must report that gap rather than silently switch installations or edit a live harness directly.

## Quickstart

Not sure where to start? Run `gentlesmith guide --check` (add `--target <id>` for one target, `--json` for agents). It is read-only and needs no terminal prompt. For each target it reports the case (`empty`, `hand-written`, `gentle-ai-only`, `legacy-gentlesmith`, `managed-in-sync`, `managed-drifted` or `refused`), why, the exact next command and what that command will change. Hand-written files lead to `gentlesmith adopt`; earlier Gentlesmith output leads to `gentlesmith target add --from-existing` (if the target is not installed) and then `gentlesmith adopt`, which takes over its region in place without changing the file's bytes.

Already have an installed, enabled `managed-block`/`prepend` target and a Profile v1 manifest? Use `gentlesmith guide --profile <manifest.yaml> --target <installed-name>`. Clearly separated blocks show the literal instruction change, what stays and both affected files. Choose Cancel (default), Review changes or Apply; exact review reuses the same saved change. Saving the review and recording an unregistered configuration are separate opt-ins, not permission to apply. After applying, Finish is the default; Review undo offers the inverse change and a separate default-no confirmation. `--details` exposes raw evidence and hashes without changing authority. Unknown/binary evidence requires exact review; missing canonical file evidence blocks the guide. Cancellation retains only separately confirmed stages and authorized bookkeeping. Successful undo is reported separately from the restored profile's current status. No TTY means no writes; setup/import and agent behavior remain outside this guide. The explicit commands below remain available.

```bash
# beta install
bun add -g gentlesmith@beta
# or
pnpm add -g gentlesmith@beta

# scan your local harness first
gentlesmith scan

# create a neutral draft from the recommended scanned source
gentlesmith import jarvis

# initialize runtime state and inspect real target availability
gentlesmith init
gentlesmith target list

# Example only: replace codex with a template/target shown by target list.
# target add is a no-op when that target is already installed.
TARGET=codex
gentlesmith target add "$TARGET"

# review the draft and selected target state
gentlesmith status
gentlesmith v1 inspect --profile .gentlesmith-v1-draft-jarvis/gentlesmith.profile.yaml

# preview the installed target without writing or rebinding it
# If preview requests one-time registration, run `gentlesmith target adopt "$TARGET"`
# and review/run its exact displayed action first. Newly created targets are registered.
gentlesmith v1 preview --profile .gentlesmith-v1-draft-jarvis/gentlesmith.profile.yaml --target "$TARGET" --json
```

Choose only a `target list` entry that is installed and enabled with mode `managed-block` or `prepend`; if it is `template only`, `target add` installs the selected template. After preview, continue only when JSON `conflicts` is empty and `previewHash` is present. Copy the fully populated `gentlesmith v1 apply ...` command from JSON `nextAction` and run that exact command. Do not type a placeholder hash. If any bound input changes, preview again.

### One-time target adoption

`target adopt` registers an existing **target definition** (the YAML under the runtime home). It does not read or change the agent's instruction file. To take over hand-written instructions already in that file, use `gentlesmith adopt --target <installed-name>` (see `PROFILE_V1.md`), which requires the target to be registered first.

New target definitions created by `init` or `target add` receive resource-scoped creation registration. Existing target YAML is preserved byte-for-byte and is **not** silently registered, even when it is already under the runtime home. For an existing installed target:

```bash
gentlesmith target list
gentlesmith target adopt codex  # example installed target name, not a profile name
```

Review the exact YAML bytes, canonical file/root identity, source hash and scope. Copy the fully populated, shell-quoted `Apply after review` command; its `--confirm-preview-hash` confirms only that immutable preview. This records permission for **future exact edits of that target's `profile` scalar only**. Adoption itself changes neither the target YAML nor any agent instruction file, and grants no other target, runtime root, or external-resource permission. Preview again after any source/identity change; old previews remain immutable.

Apply prints its integrity-checked backup, receipt and a rollback-preview command. Review that command, then copy its displayed hash-bound `--apply` command to restore the prior registration (or its absence). Rollback never restores or rewrites YAML/agent files and refuses source or canonical-identity drift. Repeated apply/rollback is idempotent; after rollback, obtain a new adoption preview before re-adopting.

Registration state lives in the selected runtime's `.target-authority/`. `GENTLESMITH_HOME` may select an isolated runtime, but does not itself authorize anything. Local hashes/inode checks detect accidental corruption, stale inputs, alias retargeting and same-byte inode replacement; they **do not** prove historical creator identity, authenticate a human principal, or defend against another process with the same OS-user access. A retained `.lock` after a crash blocks further operations: inspect it and establish that its owner exited before removing that lock. Prepared apply and interrupted rollback can then be replayed with their exact hash-bound commands. If creation was interrupted before registration, the remaining target is unregistered and needs explicit adoption.

**Integration limit:** registration is not yet consumed by the Profile v1/coach binding writers. It does not make their current apply paths beta-safe or enable additional deployment modes. Future integration must re-read registration under the write lock, prove an exact scalar-only edit, preserve every other byte, and advance/restore registration together with the binding transaction. An unrelated YAML edit (including enable/disable) invalidates its exact-byte registration; explicit re-adoption is required. Explicit remove/add re-creation records the new file identity and preserves any stale same-resource registration in a creation backup; it never registers or overwrites an existing YAML file. Do not treat a green test suite or a registration receipt as permission to run a live apply.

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

Before a prompt reaches any engine, secret values and your home directory path are redacted. `coach cleanup` and `coach assess` print how many of each were replaced, and the assessment's `run-metadata.json` records the same counts.

For a goal-directed review, use `gentlesmith coach assess`. It asks what you believe exists, what outcome you want, what must be preserved, and whether profile suggestions are actually useful. The scan, exact prompt, proposal, and run metadata are written into a new `.gentlesmith-assessments/<timestamp>/` bundle. Nothing is applied to the live harness.

After turning an assessment into a reviewed profile draft, migrate **one target at a time**:

```bash
gentlesmith coach migrate --from <draft-directory> --target codex

# Copy the preview's complete hash-bound apply command; do not omit its hashes.
gentlesmith coach rollback --transaction <transaction-id>
gentlesmith coach rollback --transaction <transaction-id> --apply
```

Synthesized migration is preview-first and requires current exact-resource target creation/adoption registration. Existing definitions need `target adopt <installed-name>` preview and its displayed exact-hash apply; migration never auto-adopts. Copy the displayed migration apply command, including `--expect-preview-sha` and `--expect-operation-sha`. The persisted operation binds source/parent/inode identity, draft inputs, exact selected removals, evidence, registration and final bytes. Only the top-level `profile` scalar is changed in the installed YAML; adjacent bytes and opaque foreign instruction bytes are preserved exactly, including BOM, CRLF and non-UTF-8 body bytes. Recognized marker tokens still require valid encoding and the existing well-formed grammar. Invalid-UTF-8 previews/selections are displayed as base64; the preview file contains the actual bytes.

Legacy precomputed whole-file migration is retired at both CLI and application boundaries. Generate an assessment-synthesis draft instead, or use `coach retire-persona --select gentle-ai:persona` for a separate exact manual operation. Unsupported automatic persona retirement remains blocked; generic preview approval is not deletion authority.

Synthesized migration retains two-resource backups and applied receipts under `~/.gentlesmith/transactions/profile-v1/completed/`. `coach rollback` restores the selected migration's instruction bytes and exact target definition, only while the recorded canonical resources, registration and applied identities still match. Existing manual transaction backups remain under `~/.gentlesmith/backups/profile-migrations/`. An interrupted successful-apply rollback retains evidence and fails closed; automatic resume for that partial undo is not implemented.

**Integration status:** byte-preservation regressions are covered through public preview, hash-confirmed apply, receipt replay and normal rollback. Independent review and work-unit isolation/native review remain pending; a green suite alone is not whole-beta readiness.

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

The canonical imported Profile v1 sequence is the Quickstart above. Use `gentlesmith export --profile .gentlesmith-v1-draft-jarvis/gentlesmith.profile.yaml --public` only when you also want to verify that the bundle is portable for sharing.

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
Inspect profiles and targets
```

`Align agent setup` can now run the complete safe path from the TUI: choose the existing profile that should become the source of truth, answer a short intent interview, let the configured local agent assess the detected harness, generate an isolated reviewable draft, and then validate one target. Generation never applies live changes; failed attempts remain available as assessment bundles for diagnosis.

Development from a local checkout remains possible with `bun link`, but the normal beta install is the package above.

Use `gentlesmith --version --json` to identify the package actually executing: package name/version, canonical package and entrypoint paths, and `entrypointSha256`. The hash fingerprints only that entrypoint, not the complete package or its dependencies; `sourceRevision: "unknown"` means no source revision is attested. Equal versions do not prove equal bytes. Use the same installation's `gentlesmith --help` for its command surface; full distributable parity requires a separately captured archive hash and payload comparison.

## 5-minute model

- **Profile** — a named agent behavior, e.g. `debugger`.
- **Profile parts** — compact persona/rules/env pieces included by the profile.
- **Capabilities** — MCPs, tools, commands, hooks, memory providers, env refs, and local path requirements tracked by the profile.
- **Status** — current target/agent/profile bindings and sync state.
- **Preview** — read-only Profile v1 planning; it reports changes and returns the hash required by apply.
- **Apply** — only happens with `--apply`.
- **Export** — a review/share package for one profile.

## Safety model

- Profile v1 destination writes require the exact reviewed preview hash and explicit `--apply`; the separate coach migration has its own preview and rollback contract.
- Profile v1 writes only its managed overlay marker on a supported target. OpenCode deployment through `opencode.json` is unsupported in this beta; its global rules file `~/.config/opencode/AGENTS.md` is a regular `prepend` target named `opencode-agents`.
- Profile v1 preview leaves target/agent bytes unchanged and persists the exact plan under the selected runtime. Apply requires that persisted hash, explicit `--apply`, fresh registration and lock-time footprint/identity checks. It changes only the direct top-level `profile` scalar and its own managed region, preserving other bytes. Missing or stale registration requests explicit one-time adoption; it never auto-adopts. Completed transaction backups and exact replay receipts are retained under `transactions/profile-v1/completed/`.

## Core model

```text
scan evidence -> imported gentlesmith.profile.yaml + artifacts -> inspect -> target preview -> hash-bound apply
```

Portable Profile v1 bundles stay separate from installed target state. Inspection and export do not change an agent. Preview plans one installed target without writing or rebinding it; apply accepts only the exact preview hash.

## Commands

Primary:

| Command | Purpose |
|---|---|
| `gentlesmith scan` | Read-only detection of importable agent instruction sources |
| `gentlesmith import [name]` | Create a Profile v1 draft from the safest scanned source |
| `gentlesmith browse` | Guided cockpit for forge/review/export and separate coach migration |
| `gentlesmith forge --from-agents <file>` | Modularize existing personal/system agent instructions into Profile v1 |
| `gentlesmith export --profile <profile>` | Review/share a profile package; add `--public` to enforce public portability |
| `gentlesmith status [--json]` | Observe current bound desired profile versus live own-region bytes; no writes |
| `gentlesmith audit [--agent <id>] [--json]` | Read-only: what each agent loads, who owns each block, what it costs, what is unsafe or duplicated |
| `gentlesmith v1 preview --profile <manifest> --target <target> --json` | Read-only preview with an exact apply hash |
| `gentlesmith v1 apply --profile <manifest> --target <target> --preview-hash <hash> --apply` | Apply only the reviewed Profile v1 plan |

Advanced:

| Command | Purpose |
|---|---|
| `gentlesmith patch` | Create a profile patch bundle from a skill/idea/markdown |
| `gentlesmith v1 ...` | Experimental Profile v1 assimilate/inspect/render tools |
| `gentlesmith init` | Deterministic runtime bootstrap only |
| `gentlesmith preset ...` | Apply fragment bundles |
| `gentlesmith skills ...` | Discover/list/reference/install skills explicitly |
| `gentlesmith update` | Update a git-clone install |

## Audit

`gentlesmith audit` shows where each agent's harness stands (Claude Code, Codex and OpenCode). It writes nothing.

| Section | What it reports |
|---|---|
| Load map | Every file each agent loads, from where and in what order: user and project scopes, imports, rules, skills and subagents (name and description at session start, body on use), settings and MCP configs. Absent and skipped locations carry their reason; files cut by Codex's combined 32 KiB cap show how many bytes were kept. |
| Ownership | Each loaded instructions or rule file split into blocks by owner: `gentlesmith`, `gentle-ai`, `synaptic`, `user` (unmarked text) or `unknown` (unrecognized or broken markers). |
| Cost | Estimated tokens at session start and on use, per file and per owner, at about 3.5 bytes per token. Current Claude models produce more tokens per byte, so the estimate runs low there. MCP tool schemas are not measured. |
| Security | Secrets with line numbers, broad permissions, hook commands, MCP commands and environment, and configs that cannot be parsed. Each finding cites the documentation it is based on. |
| Duplicates | Identical sections, MCP servers defined twice, and skills sharing a name, description or explicit trigger phrase. Within one agent the copies are paid twice; across agents they are informational. |

```bash
gentlesmith audit                       # every agent, human-readable
gentlesmith audit --agent codex         # one agent: claude-code, codex or opencode
gentlesmith audit --json                # schema gentlesmith.audit/v1: agents, entries, findings, duplicates, tokenEstimate
```

Unknown options and agents exit 1. A config that cannot be parsed is reported as a finding; the audit still exits 0.

Secret values never print. Every displayed string, paths and marker ids included, has them replaced with `[REDACTED:<kind>]`. Detection covers known token shapes (`sk-`, `gh*_`, `AKIA`, private keys, bearer tokens, credentials in URLs) and `KEY=value` assignments to secret-named keys; other shapes are not recognized.

Not evaluated yet: Codex hooks, OpenCode per-agent permission overrides and the `permissions` array, and Claude Code's `deny`/`ask` rules, per-project `allowedTools` and managed settings.

## Installed targets

`status` never bootstraps runtime, persists a preview, adopts a target or probes an agent. For a renderable bound Profile v1 on `managed-block`/`prepend`, it compares only the exact Gentlesmith-owned region: `in-sync`, `drifted`, `missing` destination, or `unmanaged` destination with no own region. Unsafe/unreadable sources, malformed/duplicate markers, unavailable desired renders and unsupported legacy adapters report `unknown` with a reason; disabled is a separate `enabled` flag. Foreign bytes do not affect equality. The desired profile is the **current binding**, not inferred historical deployment identity. Equality proves neither agent behavior nor write permission. Use `--json` for the same scoped observation, then inspect any uncertainty before considering a separate deployment preview.

Profile v1 preview and apply operate on one already-installed, enabled, explicitly registered target. Preview reports the proposed binding and destination changes without changing either resource; apply uses the exact preview hash. Target installation and broader lifecycle cleanup remain separate from this beta happy path. `v1 recover --target <name> --apply` restores an interrupted transaction after its owner has exited; it is **not** undo for a successful apply. For one completed deployment, `v1 undo <target> --transaction <original-preview-hash>` previews its exact inverse; apply requires `--apply --expect-undo-sha <undo-hash>`. See [completed deployment undo](PROFILE_V1.md#undo-one-completed-deployment) for recognized paths, retained evidence and fail-closed partial undo. Unavailable manager evidence permits only the proven own-region preservation operation, never external deletion or whole-file replacement. Coach migration is a separate writer and is not made beta-safe by this v1 integration.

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

Follow the Quickstart for the single runnable sequence. Preview reports the exact intended binding and destination changes without writing either resource. An actionable JSON result has no `conflicts`, includes `previewHash`, and returns the fully populated hash-bound apply command in `nextAction`; apply fails closed if the manifest, artifacts, installed target, destination, or intended output drifted.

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

## Import and refine Profile v1

Use `gentlesmith import jarvis` for the default scan-to-draft path. If you already know the personal/system instructions file to modularize, the lower-level equivalent is:

```bash
gentlesmith forge --from-agents ~/.codex/AGENTS.md --out .gentlesmith-v1-draft --name jarvis-draft
```

Both paths produce a neutral Profile v1 manifest and artifacts for inspection, export, target preview, and hash-bound apply. They do not write an installed target.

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

Pre-release. No compatibility promises yet. The priority is product clarity and a safe Profile v1 scan/import/preview/apply path.

## Maintainer package check

From a checkout with dependencies already present, run `bun run pack:smoke` (Bun and `tar` required). This explicit check packs with lifecycle scripts disabled, validates the public payload, and runs the extracted CLI outside the checkout with a disposable HOME/runtime. It checks package identity, help and the non-interactive guide's no-write refusal; it removes its temporary files afterward. Normal `bun test` does not invoke packaging.

This is **extracted-artifact parity with existing checkout dependencies**, not a fresh standalone installation, interactive deployment, or Gentle AI compatibility certification. It does not install dependencies, build, publish, call an agent, or modify a live harness. Missing tools/dependencies fail without an installation fallback.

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

To find out which case a target is in and what to run next, use the read-only `gentlesmith guide --check [--target <id>] [--json]` first; it never writes and works without a TTY. The interactive flow below is unchanged.

Run `gentlesmith guide --profile <manifest.yaml> --target <installed-name>` in a terminal. The guide uses the same Profile v1 preview, registration, apply and undo operations as the explicit CLI; it does not create a second writer or extend supported target modes. Add `--details` for exact file and evidence views.

The safe default is Cancel. Saving preview bookkeeping, recording an existing configuration, applying a reviewed hash and undoing a completed change are separate choices. The guide shows affected paths and readable instructions before offering apply; ambiguous byte displays require exact review. Interrupted or failed steps may leave already-authorized registration or preview evidence, and cancellation does not pretend to undo earlier completed stages.

Only installed, explicitly enabled `managed-block` and `prepend` targets are supported. Target setup, profile creation, external-region changes and interrupted forward recovery remain separate operations. Non-interactive use exits with status 1 without bootstrapping runtime state. File status is not proof that an agent behaved better.
