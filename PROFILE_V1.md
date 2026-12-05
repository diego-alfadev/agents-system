# Gentlesmith Profile v1

Profile v1 is the portable profile foundation for Gentlesmith.

It is experimental, intentionally small, and designed around this rule:

> Keep the portable source neutral; put target-specific behavior in adapters or overrides.

## Mental model

```text
gentlesmith.profile.yaml
  -> references artifacts
artifacts/*.md
  -> neutral frontmatter + markdown body
ResourceGraph
  -> derived internal validation/rendering graph
target adapters
  -> Codex / Claude / OpenCode / Pi-specific output
```

Users author the manifest and artifacts. Gentlesmith derives the graph. Artifact refs must stay inside the profile directory; absolute paths and `..` traversal are rejected.

## Manifest

```yaml
schemaVersion: 1
name: jarvis-portable
description: Portable Jarvis profile for coding agents.
capabilities:
  - id: context7
    type: mcp
    description: Fetch current library documentation through Context7.
    provider: context7
    ownership: external
    portability: reinstallable
    privacy: public
    targets: [codex, claude]
  - id: coolify-api
    type: tool
    description: Access Coolify through user-provided credentials.
    privacy: private
    env:
      - name: COOLIFY_TOKEN
        required: true
        secret: true
        description: Coolify API token from the local environment.
skills:
  - id: coolify-manager
    description: External Coolify operations skill.
    provider: skills.sh
    ownership: external
    portability: reinstallable
    privacy: public
    targets: [codex, claude]
artifacts:
  - ref: artifacts/rules/safety.md
    exposure: embed
  - ref: artifacts/skills/coolify-manager.md
    exposure: mention
targets:
  codex:
    adapter: markdown-managed-block
```

## Capabilities

Capabilities are first-class profile resources. They describe what the harness needs, not just what the agent should be told.

Supported capability types:

- `mcp`
- `tool`
- `command`
- `hook`
- `memory`

A capability can declare target applicability and environment references:

```yaml
capabilities:
  - id: context7
    type: mcp
    description: Fetch current library documentation through Context7.
    provider: context7
    ownership: external
    portability: reinstallable
    privacy: public
    targets: [codex, claude]
  - id: coolify-api
    type: tool
    description: Access Coolify through user-provided credentials.
    privacy: private
    env:
      - name: COOLIFY_TOKEN
        required: true
        secret: true
        description: Coolify API token from the local environment.
    localPaths:
      - path: ~/.config/coolify/config.json
        required: false
        description: Optional local Coolify CLI config.
```

Rules:

- `provider` records the known external ecosystem or tool without making Gentlesmith depend on it.
- `ownership` is `external`, `gentlesmith`, or `adopted`; detected plumbing defaults to `external`.
- `portability` is `portable`, `reinstallable`, `snapshot`, or `local-only`.
- A `snapshot` preserves what exists today without claiming Gentlesmith can reinstall it yet.
- Store environment variable names, never secret values.
- `env[].value` is rejected. Use `${env:NAME}` semantics at adapter/render time instead.
- Artifacts can require capabilities by id through `requires.capabilities`.
- Missing capability declarations are graph warnings today; adapter-specific writes come later.
- `localPaths` are always treated as machine-specific. Public capabilities with local paths produce warnings.

### Capability target matrix

`gentlesmith v1 inspect` also derives a conservative matrix for declared targets.

Current levels:

| Level | Meaning |
|---|---|
| `detect-only` | Gentlesmith can model, inspect, and warn, but does not write target-specific config yet. |
| `not-declared` | The capability has an explicit `targets` list and the profile target is not included. |
| `unsupported` | Gentlesmith has no matrix entry for that target yet. |
| `adapter-managed` | Reserved for future adapters that safely write target-specific config. |

This is intentionally conservative: the matrix prevents false portability claims before adapter-specific MCP/tool/hook writes exist.

## External skills

External skills are first-class profile resources, separate from the optional `skill-ref` artifact that tells an agent when to use one.

```yaml
skills:
  - id: personal-finance-portfolio-manager
    description: Personal finance workflow generated outside Gentlesmith.
    provider: gentle-ai-agent-builder
    ownership: external
    portability: snapshot
    privacy: private
    targets: [claude, codex, gemini, opencode]
```

Gentlesmith records provenance and installation locations in target overrides when known. It does not copy or take ownership of external `SKILL.md` content unless the user explicitly adopts it.

## Artifact frontmatter

Required:

```yaml
name: safety
type: rule
description: Safety and reversible-action rules.
```

Optional:

```yaml
tags: [safety, workflow]
requires:
  skills:
    - coolify-manager
  capabilities:
    - shell
  artifacts:
    - deployment-checklist
privacy: public
```

Supported artifact types:

- `rule`
- `workflow`
- `prompt`
- `context`
- `skill-ref`
- `capability-ref`

## Exposure

The resource graph is the complete validation and inspection model; rendered Markdown is a smaller operational projection. Dependency edges, warnings, privacy, tags, profile metadata, and embedded-artifact descriptions remain available through graph inspection but are not copied into the prompt.

Profile references select the prompt projection:

| Exposure | Meaning |
|---|---|
| `embed` | Render a type/title wrapper followed by the artifact body. |
| `mention` | Render a type/title wrapper plus a compact name-and-description reference; do not render the body. |
| `none` | Keep the artifact and its edges inspectable and validated; render no prompt content. |

`requires.skills`, `requires.capabilities`, and `requires.artifacts` always stay in the graph. Rendering does not weaken dependency validation: missing artifact dependencies still fail, while graph warnings remain available separately from prompt content.

## Privacy

| Privacy | Meaning |
|---|---|
| `public` | Safe to export/share. |
| `private` | User-specific but usable locally. |
| `local` | Machine/environment-specific and non-portable. |

Public exports must surface `private` and `local` artifacts before packaging.

## Target-specific optimization

Do not put target-specific fields in portable artifact frontmatter:

```yaml
allowed-tools: Bash # Claude-specific: do not put this in core artifact metadata
model: claude-sonnet # target-specific
agent: build # target-specific
```

Use manifest/adapter overrides instead:

```yaml
artifacts:
  - ref: artifacts/rules/safety.md
    exposure: embed
    overrides:
      markdown-managed-block:
        title: Operating Safety
```

For `markdown-managed-block`, a non-empty `title` override is used exactly. Without an override, the adapter humanizes `artifact.name` by replacing hyphens and underscores with spaces and capitalizing each token. Body headings never determine the wrapper title, so editing operational Markdown does not silently rename the artifact in generated output.

## Experimental commands

Render a v1 profile through the current Markdown adapter:

```bash
gentlesmith v1 render \
  --profile tests/fixtures/profile-v1/basic/gentlesmith.profile.yaml \
  --target codex
```

Inspect the derived graph and portability report:

```bash
gentlesmith v1 inspect \
  --profile tests/fixtures/profile-v1/basic/gentlesmith.profile.yaml

gentlesmith v1 inspect \
  --profile tests/fixtures/profile-v1/basic/gentlesmith.profile.yaml \
  --json
```

Compare a candidate profile against a reference profile without rendering or applying anything:

```bash
gentlesmith v1 compare \
  --reference docs/benchmarks/jarvis-reference-bundle/gentlesmith.profile.yaml \
  --candidate .gentlesmith-v1-draft-jarvis/gentlesmith.profile.yaml
```

The comparison is deterministic: artifacts, capabilities, external skills, and targets are compared by resource identity. It is intentionally a gap report, not a semantic judge. Use it before asking an agent to explain or improve the candidate.

Compare a profile snapshot with the current machine without installing or changing anything:

```bash
gentlesmith v1 rehydrate \
  --profile tests/fixtures/profile-v1/basic/gentlesmith.profile.yaml
```

The plan separates resources into present, missing binary, missing configuration, required secret, externally managed, or unsupported. Known Engram and Context7 recipes are declarative evidence only: Gentlesmith groups the required actions but does not execute installers or target writes.

Use `--home <dir> --path <dir> --clean-env` to simulate a clean machine without inheriting the current user's agent files, executable path, or environment variables.

Preview cataloging an existing `AGENTS.md`:

```bash
gentlesmith v1 catalog-agents --source AGENTS.md --json
```

Assimilate an existing `AGENTS.md` into a reviewable profile bundle directly:

```bash
gentlesmith v1 assimilate \
  --source AGENTS.md \
  --out .gentlesmith-v1-draft \
  --name jarvis-draft
```

The primary product entry point is `forge --from-agents`, backed by the `modularizeAgentsProfile` application use case so CLI, Browse, and future UI layers share the same behavior:

```bash
gentlesmith forge --from-agents AGENTS.md --out .gentlesmith-v1-draft --name jarvis-draft
```

Export a Profile v1 bundle for review or sharing:

```bash
gentlesmith export --profile .gentlesmith-v1-draft/gentlesmith.profile.yaml
gentlesmith export --profile .gentlesmith-v1-draft/gentlesmith.profile.yaml --public

# review the supported managed-block/prepend deployment
gentlesmith v1 preview --profile .gentlesmith-v1-draft/gentlesmith.profile.yaml --target codex --json
# review conflicts and the exact proposed bytes, then run the returned nextAction
```

Without `--public`, export writes a local review bundle even when private/local resources exist. With `--public`, export fails if portability checks find private/local artifacts or capabilities.

`assimilate` and `forge --from-agents` write `gentlesmith.profile.yaml` plus `artifacts/**.md`. Imported sections are marked `privacy: private` by default because existing agent files often contain personal or machine-specific behavior. It refuses to overwrite existing profile files; use a fresh output directory when iterating. Add `--dry-run` to preview without writing. The same flow is available in `gentlesmith browse` as “Modularize AGENTS.md into Profile v1 draft”.

This is the proof test for Profile v1: an existing agent bible should become named portable pieces without losing intent. Top-level preamble before the first `##` is preserved as a `context:preamble` artifact.

## Current status

Implemented and tested:

- neutral manifest parsing
- artifact frontmatter parsing
- target-specific frontmatter warnings
- workflow procedural validation
- ResourceGraph derivation
- first-class capability resources for MCPs/tools/commands/hooks/memory
- conservative capability target matrix in `v1 inspect`
- capability dependency warnings when artifacts require undeclared capabilities
- env contract validation that rejects stored secret values
- local-only path references for machine-specific capability requirements
- duplicate identity detection
- dangling `requires.artifacts` validation
- privacy/portability checks
- profile graph inspection
- markdown managed-block rendering
- AGENTS.md cataloging
- AGENTS.md assimilation into a reviewable profile bundle
- experimental `gentlesmith v1 render`
- experimental `gentlesmith v1 inspect`
- experimental `gentlesmith v1 compare`
- experimental `gentlesmith v1 catalog-agents`
- experimental `gentlesmith v1 assimilate`
- product-facing `gentlesmith forge --from-agents` and Browse entry point
- Profile v1 export with capability/privacy checks and `--public` guardrail
- experimental Profile v1 `sync` for managed-block/prepend targets
- explicit preview-linked Profile v1 apply for installed managed-block/prepend targets

Not yet wired as the default:

- `gentlesmith apply` profile switching for Profile v1 paths
- Profile v1 per-fragment/OpenCode sync modes
- richer Claude/OpenCode/Pi adapters

## Preview-linked target lifecycle

### Which case is this target in?

```bash
gentlesmith guide --check [--target <id>] [--json]   # read-only; no TTY needed
```

The check reads the installed targets (or, when none are installed, the built-in `claude`, `codex`, `opencode` and `opencode-agents` templates), their destination files, their registrations, the deployment status and the installed gentle-ai version. It writes nothing: no runtime state, no preview bookkeeping, no destination change. JSON output has a stable shape:

```json
{ "schema": "gentlesmith.guide-check/v1",
  "targets": [{ "target": "claude", "path": "/home/me/.claude/CLAUDE.md", "case": "hand-written",
                "reason": "…", "next": { "command": "gentlesmith adopt --target 'claude'", "writes": "…" } }] }
```

| `case` | Detected when | `next.command` |
| --- | --- | --- |
| `empty` | Destination missing or whitespace-only. | `target add`, the registration review, `v1 preview` of a bound `.yaml` manifest, or `forge` when no manifest is bound. |
| `hand-written` | Unmanaged text with no Gentlesmith region, optionally followed by well-formed gentle-ai regions (the same rule `adopt` uses). | `adopt --target <id>` once the target is installed and registered. |
| `gentle-ai-only` | Only gentle-ai regions. | Same as `empty`; the gentle-ai regions stay untouched. |
| `legacy-gentlesmith` | Earlier Gentlesmith output: one Gentlesmith region (canonical or legacy `agents-system` markers) that no registered Profile v1 binding manages. | `target add --from-existing <id>` when the target is not installed, the registration review when it is unregistered, otherwise `adopt --target <id>`. Unmanaged text outside every region is reported in `later` and left for a separate step. |
| `managed-in-sync` / `managed-drifted` | A registered target bound to a Profile v1 manifest, as reported by `gentlesmith status`. | `status` (in sync) or `v1 preview` of the bound manifest (drifted). |
| `refused` | A precise blocker: an installed gentle-ai that is not a verified supported release, or whose `~/.gentle-ai/state.json` is missing, unreadable or corrupt (the reason says which and names `gentle-ai sync`, or `gentle-ai install`, to rewrite it; Gentlesmith never runs them), a destination that cannot be inspected (the reason names the errno, such as `ELOOP` for a symlink loop or `EACCES`), hand-written text split around foreign regions, malformed markers, a literal gentle-ai marker in prose, a byte-order mark, non-UTF-8 bytes, or a disabled or unsupported-mode target. | `null`, or the one fixing command (for example `target enable`). |

Target preconditions come from the same `checkAdoptionTarget` function that `adopt` uses, so the check and `adopt` cannot disagree. Every `next.command` keeps its own preview and consent steps; `next.writes` says what it will change.

For an **installed, enabled managed-block/prepend target**, use the preview-linked apply path rather than rebinding the target manually:

```bash
gentlesmith v1 preview --profile .gentlesmith-v1-draft/gentlesmith.profile.yaml --target codex --json
gentlesmith v1 apply --profile .gentlesmith-v1-draft/gentlesmith.profile.yaml --target codex --preview-hash <hash-from-preview> --apply
```

Preview is read-only. The hash binds the manifest, referenced artifact bytes, installed target definition, destination bytes or absence, and intended output. Apply rechecks ownership and those inputs, then backs up the target and destination before atomically replacing each file. It revalidates source, target, and destination immediately before each rename and checks its writes afterward. This is **not** a two-file atomic filesystem operation or a filesystem compare-and-swap against non-cooperating writers: another process can still change a file between the final check and rename. Do not run other writers against these files concurrently.

The ownership evidence a preview binds is scoped to the file it writes: its destination, its target definition and registration, the gentle-ai version and `~/.gentle-ai/state.json` that govern every carrier, and every evidence diagnostic without a path. Claims, file snapshots and diagnostics about *other* agents' instruction files (another gentle-ai carrier such as `~/.codex/AGENTS.md` when writing `~/.claude/CLAUDE.md`) are left out, so applying one target does not invalidate a pending preview of another. Blocking evidence anywhere still refuses, because preflight decides on the full evidence before it is narrowed, and the lock-time write boundary rechecks the full manager evidence.

#### Symlinked destinations

A destination that is a symbolic link (for example `~/.claude/CLAUDE.md` pointing into a dotfiles repository) is resolved once, at preview. The preview binds both the link (its path and link text) and the resolved file's identity and bytes; apply and undo write the resolved file in place with an atomic replace in its own directory and leave the link itself untouched. Apply and undo refuse, naming the link, when it no longer has the reviewed link text or no longer resolves to the bound file; a changed resolved file is ordinary destination drift. These links keep refusing with a precise reason, in preview and in `guide --check` alike: a dangling link, a link to something other than a regular file, a hard-linked resolved file (`nlink` not 1, since an in-place write would change every name), a chain with any hop or its final file outside the home directory, and a loop (`ELOOP`). `guide --check` classifies a usable link by the resolved file's bytes and names the link in its reason.

If the second step fails, Gentlesmith independently attempts to compensate both resources. After a crash or incomplete compensation, it retains a sealed transaction journal and exact backups under `$GENTLESMITH_HOME/transactions/profile-v1/<target>/` and refuses another apply for that target. Inspect the files, then run `gentlesmith v1 recover --target <target> --apply`. Recovery verifies the journal/backup hashes and current regular-file identities, restores only resources still matching the transaction's intended bytes or their original bytes, and leaves third-party changes untouched. It retains evidence and fails if verification or any restoration fails; resolve those changes manually before retrying recovery. After recovery, preview again for a new hash.

For automation, use the conflict-free JSON preview’s `nextActionJson` after reviewing the preview and obtaining consent. It selects JSON apply output without modifying the existing human-oriented `nextAction`. Successful JSON apply (including a verified replay) returns `receiptPath` for direct reading and `undoPreviewAction` for preparing an inverse preview. Neither field authorizes undo; review the inverse preview separately.

### Undo one completed deployment

Select the original completed apply's preview hash explicitly; undo never chooses the latest transaction:

```bash
gentlesmith v1 undo codex --transaction <original-preview-hash> --json
gentlesmith v1 undo codex --transaction <original-preview-hash> --apply --expect-undo-sha <undo-hash-from-preview> --json
```

The distinct persisted undo preview binds that transaction, verified backups, current identities/registration and fresh manager evidence. This beta supports the existing managed-block/prepend adapters at recognized global or current-workspace instruction paths. Undo restores exact prior destination bytes/mode (or removes only the verified transaction-created destination when originally absent), exact prior target YAML bytes and registration for the proved restored inode. It does not grant general rewrite or external deletion permission. Canonical parents, bytes, inodes, registration and manager evidence are rechecked under the shared lock and at the destination write boundary.

Undo of a transaction is allowed only when both hold:

- **Content:** the target YAML and destination hold exactly the bytes and mode that transaction left. Inode and timestamps are not compared, because every Gentlesmith write replaces the file. Profile sources are neither compared nor bound into the undo preview: undo restores from sealed backups and never reads them, so editing or deleting them after the apply (even between undo preview and `--apply`) does not block undo.
- **Only Gentlesmith undos in between:** the target's registration record is the one the transaction left, or was reached from it only by completed `v1 undo` of later transactions on the same target, in reverse order.

So after `A` then `B`, undo `B` first, then `A`. Undoing `A` while `B` is still applied is refused with the exact `v1 undo` command for `B`. A byte changed outside Gentlesmith in the destination or target, or an unknown registration record, is refused with the drifted path. When later transactions were undone in between, the undo preview lists them in `undoneSince` (`[{ transaction, undoneAt }]`) and the human output prints one warning line per transaction, before any `--apply`. Only the transaction hashes are sealed into the undo hash; `undoneAt` is display-only (older receipts without it fall back to the receipt file time), so it cannot force a re-preview. Only completed transactions on that chain are verified. Unreadable or tampered evidence whose `journal.json` still names a registration record the chain never passes through is reported in `warnings` (one human `Warning:` line each) and does not block. Evidence that could sit on the chain refuses undo and names its directory: its journal names a record the chain steps from (even when a verified transaction also followed that record, since the step is then ambiguous), or its record is unknown because `journal.json` is missing, unreadable, or has no valid `registrationBeforeSha256`. An empty completed directory was never a transaction and is ignored.

The conflict-free JSON undo preview adds `nextActionJson` alongside the unchanged human-oriented `nextAction`. After consent, execute the returned JSON action verbatim. Successful JSON undo apply (including verified replay) returns `receiptPath` for the sealed undo receipt; read that path directly, without listing folders or guessing filenames. Preview-only commands do not return a completion receipt path.

Backups and forward/undo receipts remain under `transactions/profile-v1/completed/<target>-<original-preview-hash>/`. Repeating the exact undo validates the restored state before reporting unchanged; the old forward apply receipt cannot replay afterward. Drift, tampering, unsupported paths and incomplete undo fail closed. An interrupted completed undo retains evidence for inspection and has no automatic resume in this beta; `v1 recover` is only for interrupted forward apply. Coach rollback remains a separate flow. As with forward apply, do not run non-cooperating writers concurrently: final-check-to-rename/unlink is not a filesystem compare-and-swap.

### Adopt an existing hand-written file

When the destination already holds hand-written instructions, prepending a managed block would make the agent read every instruction twice. `adopt` takes ownership of those bytes instead, without changing what the agent reads:

```bash
gentlesmith adopt --target claude --json            # writes a draft, then returns a v1 preview
# review, then run the returned nextActionJson (a normal v1 apply)
gentlesmith v1 undo claude --transaction <preview-hash> --json   # optional exact undo
```

The target must be installed, enabled, registered and in `managed-block` or `prepend` mode; otherwise `adopt` fails and names the `target add` or `target adopt` command to run. The two are different steps: `target adopt <name>` registers the target definition only and never reads or changes the destination file; `adopt --target <name>` adopts the destination file's content. It reads the target destination and drafts a profile (default `$GENTLESMITH_HOME/drafts/adopted-<target>-<first 12 hex of the adopted bytes' SHA-256>/`, or `--out`; the directory must not exist) with one artifact for the text before the first `## ` heading (including an H1), when present, and one artifact per H2 section. Each artifact body is the exact bytes of its span. The manifest carries `adoption: { render: verbatim, sourceSha256 }`, so rendering concatenates the raw artifact bodies with no added headings, trimming or separators. Profiles without `adoption` render exactly as before.

The preview is the ordinary v1 transaction: the plan deletes the selected unmarked span (`manual-span-delete`) and prepends the Gentlesmith region to what remains (`own-managed-splice`). Both proofs, including the digest of the selected bytes, are bound into the preview hash that apply confirms. After apply the file is the original with marker lines around the adopted bytes:

```text
<!-- gentle-ai-overlay:gentlesmith -->
…adopted bytes, unchanged…
<!-- /gentle-ai-overlay:gentlesmith -->
```

Separator rules:

- The close marker starts its own line. If the adopted bytes do not end with a newline, one is added before it.
- When the whole file is adopted, nothing follows the close marker.
- Before foreign regions, the region is followed by the existing blank-line separator. If the original prefix ended with a blank line, one of its newlines stays outside the region and the result differs from the original only by the two marker lines. Otherwise one newline is added.

Only one contiguous unmanaged span can be adopted: either the whole file, or text before well-formed foreign regions such as `<!-- gentle-ai:<id> -->` pairs (nested pairs included). Foreign regions stay byte-identical. `adopt` refuses and writes nothing when:

- the hand-written text is split around foreign regions;
- the file holds more than one Gentlesmith region (a single one is earlier output; see below);
- the file is empty or whitespace-only, starts with a byte-order mark, or is not UTF-8;
- markers are malformed;
- the adopted text contains a literal `<!-- gentle-ai:` or `<!-- /gentle-ai:` string, which gentle-ai may delete on its next sync;
- the ownership preflight blocks. In that case its own draft is removed.

Once the region exists, previewing the adopted profile again plans no change. If the hand-written bytes change before apply, the preview and apply refuse and ask you to run `adopt` again; the changed bytes get a new default draft directory, and earlier drafts are left untouched. Running `adopt` again over unchanged bytes reuses that draft and previews it again (`draft.reused: true`), but only when the directory still holds exactly the files adopt would write for the same target and bytes; a draft you edited, or any other existing directory, is refused and left untouched, so pass a new `--out`. A reused draft is kept when the preview blocks.

#### Adopt earlier Gentlesmith output

A destination written by an older Gentlesmith holds one Gentlesmith region, usually followed by gentle-ai regions. Generated output is never a source, with one narrow exception: `adopt` may read the **interior of that single region** (the bytes after the open marker's line break, up to the close marker), because only Gentlesmith wrote it. Foreign regions and any text outside our region are never read as a source, and every other source of generated output (for example `import`) still requires the audited `--ownership-override`.

```sh
gentlesmith guide --check --target claude --json   # legacy-gentlesmith; next.command registers or adopts
gentlesmith target add --from-existing             # installs and registers each built-in target whose destination already holds our region
gentlesmith adopt --target claude --json           # draft from the region interior, then a v1 preview
```

- The draft has one artifact per `<!-- fragment: <name> -->` line, named after it, with that line kept inside the artifact (leading blank lines join the first one). Without fragment lines it falls back to the per-H2 split. The manifest records `adoption: { render: verbatim, sourceSha256, origin: gentlesmith-region }`; the digest is the interior's.
- The preview is an ordinary own-region replacement (`changes[].action: replace-block`, with `bytes: unchanged` when the bytes are identical). Applying it rebinds the target to the draft and leaves the file byte-identical; the transaction only establishes management and its undo receipt. Undo returns the original bytes.
- Regions written with the older `agents-system:start`/`agents-system:end` markers are adopted the same way, except that the own-region write emits only current markers: those two marker lines become `<!-- gentle-ai-overlay:gentlesmith -->` lines, the interior and all other bytes stay identical (`adoption.markersRewritten: true`), and undo restores the old markers.
- Until the target is bound to the draft, preview and apply refuse if the region no longer holds the interior the draft was built from; run `adopt` again.
- Each adopt that reaches a preview writes an audit receipt (`operation: own-region-source-read`) under `$GENTLESMITH_HOME/audit/ownership-overrides/`, next to the import override receipts, bound to the file and interior SHA-256 and the preview hash. The receipt records the read; consent is still the hash-bound apply.
- Text outside every managed region (for example notes between our region and the first gentle-ai region) stays untouched and is reported in `adoption.unmanaged` and `laterSteps`; taking it over is a later, separate step.
- It refuses and writes nothing for two Gentlesmith regions, malformed markers, a file with only foreign regions, an empty region, markers that do not sit on their own lines, or a literal gentle-ai marker inside the region.

`target add --from-existing [<template>]` registers only `managed-block`/`prepend` built-in templates. Only a missing destination counts as holding no output: one that exists but cannot be read (for example `EACCES` or `ELOOP`) is listed with its path and errno, nothing is installed for it, and the command exits non-zero. The built-in `opencode` template deploys `opencode.json` in `opencode-agent` mode and is never registered this way. OpenCode's global rules file `~/.config/opencode/AGENTS.md` (loaded before every workspace `AGENTS.md`) has its own `prepend` template, `opencode-agents`: earlier output there is detected, and hand-written or legacy content is adopted, applied and undone like `claude` or `codex`.

#### Change content after adopting

`adopt` only wraps the current bytes. To add or change instructions, apply the wrap first, then edit the draft (Gentlesmith's own copy, not the agent file) and run an ordinary preview. A draft edited before the wrap is applied no longer matches the destination, and its preview is refused. The adopt result names the route in `editThenPreview`; the human output prints the same list and command after the apply action:

```json
"editThenPreview": {
  "afterApplying": "nextAction",
  "sections": [{ "ref": "sections/02-safety.md", "heading": "Safety", "path": "<draft>/sections/02-safety.md" }],
  "command": "gentlesmith v1 preview --profile '<draft>/gentlesmith.profile.yaml' --target 'claude'",
  "commandJson": "gentlesmith v1 preview --profile '<draft>/gentlesmith.profile.yaml' --target 'claude' --json"
}
```

`sections` follows `draft.artifacts`; the preamble entry has no `heading`. After the wrap apply, edit one section file, run `commandJson`, review its diff, and on consent run the `nextActionJson` that preview returns. Each apply is its own transaction; undo the content edit with the `undoPreviewAction` its apply returned.

### Recovery before transaction publication

Apply stages private backups and a sealed journal before publishing the transaction.
If the process exits before publication, `gentlesmith v1 recover --target <name> --apply`
can release only a dead shared lock bound to that exact sealed preparation token.
It leaves all staged evidence intact and does not alter the target, registration or destination.
An unrelated lock, a mismatched preparation or a published transaction with a missing/invalid
journal remains blocked for manual inspection; absence alone never permits cleanup.

Recovery is not a guarantee across every instruction boundary: interruption between a
resource rename or registration transition and recording its after-identity can require
manual inspection. Identity drift is refused rather than overwritten.

### Undo adapter path recognition

Undo recognizes a supported instruction filename in the same canonical directory,
including directory aliases such as macOS `/var` and `/private/var`. It does not
follow a filename symlink to grant recognition to an unrelated destination.
For a symlinked destination, recognition uses the configured link path, not the file it resolved to.
Recognition alone is not ownership or write authority: the existing exact
transaction, registration, filesystem identity, content, and drift checks still
apply before restoration.
