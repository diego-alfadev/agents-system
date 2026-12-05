# Roadmap — gentlesmith

Goal: make gentlesmith the portable harness-profile layer for AI coding agents.

## North Star

Gentlesmith is not only a persona or prompt manager. A useful agent profile must describe:

- **Behavior** — personas, rules, workflows, prompts, context, and skill references.
- **Capabilities** — MCP servers, tools, commands, hooks, memory providers, and agent-specific integrations.
- **Environment contract** — required env vars, secret references, local paths, privacy boundaries, and portability warnings.

The near-term product must optimize for **time-to-value under 5 minutes**: scan the user's current setup, explain what was found, create a reviewable modular profile, preview what will change, and then apply safely.

Strategic rule: first model capabilities as first-class profile resources, then automate adapter-specific writes. Do not build broad "scan everything" or MCP-server automation before the profile model and safety checks can represent what they discover or mutate.

Pending product decision: choose a distinct public name after the current beta foundation and Jarvis dogfood are stable, but before external launch and real-user onboarding. Keep the package/CLI/runtime-path/marker/schema rename in one dedicated internal cutover rather than mixing it into feature slices. There are no external users yet, so this cutover does not require a legacy compatibility bridge.

## Current priority — 2026-10-25

**Deliver a usable agent-first MVP for adversarial product, UX and commercial evaluation.** Claude Code is the first reference; Claude Code, OpenCode and Codex are all in scope. The user's own agent is the primary interface. A minimal TUI is part of this MVP, not only later polish. This sequence supersedes older ordering without treating historical checks as current proof.

A generalist should be able to ask for a finance-agent profile, or ask why the agent keeps prompting about PRs and how to change that behavior. Reuse, derive or create a profile; inspect candidate instruction sources; distinguish evidence from hypotheses; propose a selected change with readable preview, explicit authorization and undo. One shared convention and engine must serve the CLI, embedded skill and TUI. Behavioral improvement must be observed, not inferred from a successful file write.

Portable profiles remain separate from the private/local **Env Baseline Layer**: machine/tool context, host-specific bindings and secret references are not public profile content. This does not authorize SSH connections or a new SSH subsystem. Unknown ownership remains unknown; semantic inference never authorizes arbitrary external-region removal.

### Ordered delivery

1. **Coherent packaged base.** Preserve mixed WIP, make extracted-package checks repeatable, and separately prove consumer dependency/installability. Matching version strings are not parity. No global reinstall or publication is implied.
2. **Convention, CLI and thin skill.** Complete both reference journeys on Claude Code, reusing the existing authority/preview/apply/undo engine. Keep model invocation, output scope and observable costs explicit; unavailable evidence stays unknown.
3. **OpenCode and Codex.** Prove the same journeys without flattening target-native capabilities or treating model-provider support as native-agent integration.
4. **Minimal TUI.** Select profiles/targets, inspect readable changes, apply and undo through the same contracts; no second reconciliation engine.
5. **Reproducible candidate and adversarial review.** Evaluate task completion, scope comprehension, inappropriate edits, rollback and observed behavior, then challenge product value and commercial differentiation against free-form agent editing.
6. **After evaluation.** Keep final rename separate before external launch, with no legacy bridge required. Controlled harness comparisons, advanced plugin integration and provenance-backed improvement are useful-next experiments, not a new OS, benchmark platform, MCP requirement or universal updater before MVP review.

Implementation locator: `odd/tasks/agent-first-mvp.md`; full recovery mirror: `odd/agent-first-mvp/tasks`. The first unit is explicit `bun run pack:smoke`, not a claim of clean installation or interactive deployment.

### Historical evidence and current limits

- Published and checkout `0.4.0-beta.0` expose different surfaces; matching versions do not establish artifact identity. Earlier RC0 parity is historical, not proof for the current dirty checkout. This does not establish that the published package is corrupt.
- The published assessment's four workspace artifacts are explicit CLI writes; no model write violation was demonstrated. Effective model and quota/cost were not recorded for that run.
- Jarvis byte preservation was verified, but unbacked Claude/shared-skill surfaces prevent complete recovery claims. Byte equality does not establish behavioral equivalence.
- The local managed-update assessment is a pure supplied-evidence gate, not a wired published journey. Unsupported or ambiguously owned native resources remain manual/blocked until their contracts are verified; do not claim 100% rollback or absolute control over a free-running agent.
- Evidence: Engram #3930, #3940, and accepted decision #3942. No code, builds, installs, agent runs, commits, or publication are authorized by this roadmap refresh.

## Current progress — 2026-09-22

**Core package and happy-path evidence are complete; launch readiness is not.**

RC0 proved package parity through a disposable installed-package lifecycle. RC1 completed the imported Profile v1 preview-linked apply path with exact-hash validation, guarded writes, rollback, and crash recovery. Remaining launch work includes the product-name decision, release/update lifecycle, and real-user validation; this does not claim publication, rename completion, or unified-TUI completion.

These progress indicators measure the product loop, not the number of checked boxes:

```text
discover → understand → compose → validate → preview → apply → maintain
```

| Product slice | Progress | Remaining focused iterations |
|---|---:|---:|
| Profile model, resource graph, privacy, export | 90% | 1 |
| Scan and deterministic harness discovery | 82% | 1–2 |
| Agent-assisted assessment and generation bridge | 78% | 1–2 |
| Safe target adapters and capability writes | 48% | 2–3 |
| Unified TUI and first-run experience | 42% | 2–3 |
| Beta lifecycle, upgrade path, and real-user validation | 35% | 2+ |

### Next five iterations

1. **Stabilize the Jarvis human golden** — finalize the intended profile and set gentle-ai to unmanaged/custom persona mode before any target apply.
2. **Task-risk engine policy** — recommend quality for whole-harness migration, probe model routability, and extend usage telemetry beyond OpenCode.
3. **Rehydration detail** — split gaps into missing binary, missing config, externally managed, and adapter-installable; add verified recipes one resource at a time.
4. **Native capability preservation** — retain target-only resources and report exact/degraded/unsupported translation instead of flattening them.
5. **Unified TUI path** — make the default `gentlesmith` command cover scan, assess, forge, inspect, preview, capability gaps, and engine configuration.

### 2026-07-04 product correction

Recent dogfood moved model probing and rehydration planning forward, but the next proof point is now clearer: stabilize Jarvis as a **composable reference profile**, not only as a rendered markdown output. The benchmark should prove that Gentlesmith can plug/unplug named parts, preserve target-native capabilities, and derive specialist variants without losing provenance.

Immediate focus:

1. Turn the Jarvis human golden into a reviewable reference bundle.
   - 2026-07-07: recovered Jarvis bundle exists as a manual evidence-backed candidate under `docs/benchmarks/jarvis-recovered-bundle-2026-07-07/`.
   - 2026-07-18: the portable reference bundle is the finalized human golden; the recovered bundle remains frozen evidence and the canonical Codex render has an exact regression snapshot.
2. Compare Gentlesmith's generated proposal against that reference.
   - 2026-07-18: contract comparison now fingerprints operational content, exposure, requirements, overrides, capabilities, skills, and targets without claiming behavioral equivalence. Assessment-to-Profile-v1 synthesis remains the missing link before this proof is end-to-end.
3. Preserve target-native constructs such as chat modes, prompt/instruction files, skills, MCPs, hooks, plugins, and playbook-like procedures as resources instead of flattening them into one prompt.
4. Keep the happy path simple: users organize their agent; advanced graph terms stay behind progressive disclosure.

The first three iterations should produce a trustworthy end-to-end dogfood result. The remaining two turn that result into the public beta experience.

## P0 — Initial runtime foundation (historical)

These completed items record the pre-Profile-v1 runtime foundation. They are historical implementation milestones, not the current public happy path.

- [x] Runtime state lives outside the repo in `~/.gentlesmith`.
- [x] `sync` renders installed targets from runtime-local target definitions.
- [x] Local profiles can be bound to targets.
- [x] `apply <profile>` switches enabled targets with dry-run by default.
- [x] Sync/apply detect same-destination target collisions before writing.
- [x] `forge` exists.
- [x] `forge` auto-bootstraps runtime state when needed.
- [x] `forge` writes self-contained Workbench bundles by default.
- [x] `forge` can inherit an env baseline from local profiles or stay env-agnostic for portable profiles.
- [x] `init` is deterministic bootstrap, not a competing onboarding wizard.
- [x] Discovery is internal via `DiscoverySnapshot`.
- [x] README originally led with `gentlesmith forge`; RC2 replaced that historical onboarding path with scan/import and preview-linked apply.
- [x] Docs clarify multi-profile behavior: targets bind to profiles; profiles can exist without being synced.

## P1 — Gentle-ai and OpenCode alignment

The completed OpenCode sync/apply entries below are historical adapter milestones. They do not replace the current public Profile v1 preview-linked apply path.

- [x] gentle-ai/toolchain discovery runs under the hood.
- [x] Integration fragments exist for Engram, Context7, and SDD.
- [x] OpenCode sync registers Gentlesmith profiles as selectable primary agents.
- [x] `apply <profile>` sets OpenCode `default_agent` to the selected Gentlesmith profile.
- [x] Contract states gentlesmith must not touch `gentle-orchestrator` or `sdd-*`.
- [x] Verify coexistence against gentle-ai v2.1.6 and confirm the post-release v2.1.7 work does not change persona, state, marker, Agent Builder, or skill-registry contracts.
- [ ] Replace exact gentle-ai product-version allowlists with a versioned/fingerprinted ownership contract so compatible patch releases do not degrade to whole-file claims.
- [x] Validate a reusable marked-region manager adapter with both gentle-ai and Synaptic instead of adding per-tool preflight logic.
- [ ] Validate OpenCode selectable profiles in a real OpenCode session.

## P2 — Browse cockpit

**Future full-TUI phase:** ship a polished visual terminal experience only after exact-operation safety, truthful desired-versus-live status, successful apply undo, and guided-path refinement informed by real-user learning. Gentle AI is a quality benchmark, not a design to copy; full-TUI completion is not required for the current safety/private-beta flow.

The agent and TUI must share one preview/apply/rollback/permission engine: no separate business logic or broader write authority. Cover accessible exploration, comparison, preview approval, clear progress/errors/recovery, and coherent keyboard navigation. Validate whether the TUI should complement or serve as a fallback to agent-mediated use, including for less technical users; do not assume that audience prefers a terminal interface. Design, library, and implementation choices remain open.

- [x] Browse shows discovery snapshot.
- [x] Browse shows installed/global skills.
- [x] Profile workspace opens profile, fragments, and skill roots.
- [x] Browse exposes apply/switch and export/review profile actions.
- [x] Browse shows the configured AI-help posture without exposing engine internals by default.
- [x] Browse provides guided AI-help setup and management.
- [ ] Improve spacing/back navigation to match gentle-ai TUI quality.
- [ ] Add first-class target/profile rebinding in Browse instead of relying on advanced CLI.
- [ ] Redesign the default cockpit around user outcomes: organize, create, improve, switch, and review.
- [ ] Add branded forge/loading motion without delaying actionable feedback.
- [ ] Keep engine, adapter, resource-graph, and translation terminology behind progressive disclosure.
- [ ] Make every destructive or costly operation preview its effect, active model posture, and rollback boundary. Profile migration now has verified backup/rollback; remaining write surfaces still need the same contract.

## P3 — Skills

- [x] Skills are discovery/toggle/reference only.
- [x] Skill builder is out of scope.
- [x] Minimal L1 skill references use compact local `references/<slug>` fragments.
- [x] Third-party skills stay external/upstream, not vendored as built-ins.
- [x] Confirm the Agent Skills/skills.sh CLI model: canonical copies, per-agent symlinks or copies, global/project scopes, and `find/list/update/remove` workflows.
- [ ] Discover installed skills through canonical Agent Skills roots and symlinks, preserving source, version/lock, target, scope, and ownership provenance.
- [ ] Recommend skills for a profile or project with explicit utility, overlap, trust, portability, and context-cost explanations.
- [ ] Delegate installation to the canonical skills CLI initially, always behind preview and consent; keep profile references independent of the installer.

## P4 — Packaging

- [x] Define npm package file allowlist.
- [x] Document global install and clean-start workflow.
- [x] Publish package once CLI/runtime semantics stabilize.
- [ ] Add release/update story that does not depend on local repo path.

## P5 — Plugin path

- [x] Forge bundles include bridge-readiness context when gentle-ai is detected.
- [ ] Define how gentle-ai should expose gentlesmith in its TUI.
- [ ] Verify gentle-ai public plugin/bridge contract before implementing transport.
- [ ] Decide whether OpenCode profile registration should eventually be delegated to gentle-ai.

## P6 — Profile v1 foundation

- [x] Define neutral `gentlesmith.profile.yaml` v1 manifest contract.
- [x] Define external Markdown artifacts with minimal frontmatter.
- [x] Derive internal `ResourceGraph` from manifest + artifacts.
- [x] Add privacy/portability checks for `public`, `private`, and `local`.
- [x] Add `embed`, `mention`, and `none` exposure semantics.
- [x] Add experimental Markdown managed-block adapter.
- [x] Add AGENTS.md cataloging as a proof test for modular profile assimilation.
- [x] Add AGENTS.md assimilation into a reviewable profile bundle.
- [x] Add experimental `gentlesmith v1 render`, `gentlesmith v1 inspect`, `gentlesmith v1 catalog-agents`, and `gentlesmith v1 assimilate`.
- [x] Add product-facing `gentlesmith forge --from-agents` and Browse entry point for modularizing existing AGENTS.md files.
- [x] Extract AGENTS.md modularization into a UI-ready application use case under `src/application`.
- [x] Historical adapter milestone: wire Profile v1 rendering into `sync` for managed-block/prepend targets; the current public path uses preview-linked apply.
- [ ] Either extend preview-linked Profile v1 apply to per-fragment/OpenCode modes or explicitly report those modes as unsupported.
- [x] Wire Profile v1 privacy/capability checks into `export` with a `--public` guardrail.
- [ ] Add richer Claude/OpenCode/Pi adapters.

## P7 — Capabilities as first-class profile resources

- [x] Define Profile v1 capability resources for MCP servers, tools, commands, hooks, and memory providers.
- [x] Define env contract fields for required variables, secret references, and local-only paths.
- [x] Extend `ResourceGraph` validation to report missing capabilities and reject inline env secret values.
- [x] Extend `ResourceGraph` validation to report unsupported target mappings.
- [x] Extend `ResourceGraph` validation to report local-only paths.
- [ ] Extend validation to report unsafe secret material beyond env values.
- [x] Extend `inspect` to show behavior + capabilities + environment contract.
- [x] Add conservative adapter capability matrix for Claude Code, Codex, OpenCode, Antigravity, Pi, and gentle-ai.
- [x] Start with "detect and warn" for capabilities before writing full target-specific MCP/tool/hook config.
- [x] Record capability provider, ownership, and portability in Profile v1 exports and generated drafts.
- [ ] Detect provenance for known managers such as gentle-ai instead of leaving detected providers generic.
- [x] Detect gentle-ai Agent Builder skill provenance from its registry across Claude, Codex, Gemini, and OpenCode installations.
- [x] Promote selected external skills into the Profile v1 graph with ownership/provenance instead of copying them silently.
- [ ] Promote selected capabilities from `detect-only` to adapter-managed writes once each target contract is verified.

## P8 — Time-to-value scan path

- [x] Make the public beta smoke path a short product flow, not a long implementation command.
- [x] Add read-only `gentlesmith scan` before import/apply.
- [x] Prefer `gentlesmith browse` now and a future richer `gentlesmith import` flow over asking users to memorize `forge --from-agents <path> --out <path> --name <name> --target <target>`.
- [x] Clarify first-class scope: personal/system agent instructions first; project-level overlays later.
- [ ] Model profile layering explicitly before selling project `AGENTS.md` assimilation as a primary use case: `personal profile > project overlay > memory/context`.
- [x] Turn existing discovery + `forge --from-agents` into a read-only "scan current setup" entry point.
- [x] Detect existing agent instruction configs plus MCP/plugin/hook/agent capability hints.
- [ ] Detect active profiles, installed skills, and known toolchain integrations.
- [x] Generate scan review with clear sections: importable behavior, generated sources, project overlays, duplicate sources, and excluded transient sections.
- [x] Add a goal-driven assessment interview before agent inference.
- [x] Write scan evidence, exact prompt, proposal, and run metadata into an isolated review bundle.
- [x] Keep additional profile suggestions opt-in instead of inferring unwanted scenarios.
- [x] Allow explicit engine/model selection and record generation duration without fabricating token counts.
- [x] Capture OpenCode token usage from its structured event stream.
- [x] Preserve failed/incomplete assessment attempts as retryable bundles.
- [x] Distinguish live instruction evidence from rendered previews and detect competing persona ownership.
- [x] Record target destination file identity so aliases do not appear as different sources.
- [x] Parse assessment proposals into a validated structure for human-vs-agent comparison.
- [x] Accept an optional strict `profileSynthesis` contract so an assessment can propose behavioral Profile v1 artifacts while capabilities, skills, and targets remain limited to frozen detected evidence.
- [x] Compile validated synthesis into an isolated deterministic Profile v1 candidate with stable provenance, explicit legacy fallback, no live rediscovery, and immediate contract comparison.
- [x] Prove the synthesis compiler hermetically with a frozen Jarvis frontier fixture; keep fixture compilation separate from claims about fresh model quality.
- [x] Run one consented real-engine Jarvis synthesis and compare its candidate with the finalized human golden.
  - 2026-07-19: Codex `gpt-5.4` completed the synthetic sanitized run in 91.5 seconds. The pipeline passed, while the candidate covered 4/18 golden resources because the fixture intentionally limited operational evidence and the model collapsed several behavioral responsibilities into one artifact. Evidence and verdict live under `docs/benchmarks/jarvis-frontier-codex-gpt-5.4-2026-07-19/`.
- [ ] Make the assessment contract distinguish one profile from multiple independently changeable artifacts, then rerun the frontier benchmark with a richer sanitized evidence fixture.
- [x] Plan transactional migration explicitly at `coach migrate` time for synthesized drafts, using the installed target destination and the shared ownership gate before preview/apply/rollback.
  - 2026-07-19: synthesized drafts now resolve only trusted installed targets at review time, render the selected Profile v1 target, preserve foreign regions, default to write-free preview, apply through backup/transaction/rollback, report idempotent no-change runs, and reject target-root symlink escapes.
  - 2026-07-19: explicit normalized H2 retirement now supports current-to-desired cleanup without whole-file replacement. Preview binds apply to a SHA-256 receipt, protected managed regions cannot be retired, preserved bytes remain byte-exact, and idempotence requires a matching retirement transaction receipt.
- [x] Start normalizing observable engine events with privacy-safe OpenCode steps/tool names plus model, duration, tokens, and errors.
- [ ] Extend structured activity capture to Codex, Claude Code, and Gemini CLI adapters.
- [x] Start validating model claims against deterministic ownership and migration-safety evidence.
- [x] Generate an atomic, reviewable Profile v1 draft with selected detected capabilities, unresolved capability gaps, private/local assumptions, and isolated previews per target.
- [ ] Keep scan output safe by default: never persist secret values, only references such as `${env:KEY}`.
- [x] Add a short success path: `scan` → `import jarvis`.
- [x] Add a full short success path: `scan/import` → `status` → `v1 inspect` → preview-linked, exact-hash apply.

## P8.5 — Generation engine policy

- [ ] Keep scan, browse, inspect, validate, render, preview, import, and export usable without an installed agent.
- [x] Trigger engine onboarding only before the first generative operation.
- [x] Discover installed engines and available models through target adapters where supported.
- [x] Save an explicit engine profile: agent, model, quality/cost posture, and risk level.
- [x] Never run an auditable assessment with an unknown implicit model.
- [x] Show the active engine profile in the TUI before execution.
- [x] Treat economical/free models as lower-confidence proposal engines, not as automatic migration authorities.
- [x] Require preview-only migration warnings for low-confidence engines.
- [x] Preserve a custom mode for power users and future local/OpenAI-compatible providers.
- [x] Run a frozen Jarvis benchmark across economical, mid-tier, and frontier models and compare it with the human golden.
- [x] Surface OpenCode JSONL provider errors even when the CLI exits successfully.
- [x] Add initial task-risk policy on top of engine posture: quality recommended for whole-harness assessment, cheaper tiers allowed for bounded generation.
- [x] Probe model routability before saving engine configuration and before a large assessment; model discovery alone is not sufficient.
- [ ] Distinguish an engine executable found on `PATH` from a verified healthy engine, and support a clear recovery path when the first matching wrapper is broken but another installed executable is usable.
- [ ] Capture token usage from Codex, Claude Code, and Gemini CLI when available.

## P8.6 — Portable core without native capability loss

- [ ] Model portable semantic intent separately from target-native implementation.
- [x] Add minimal capability snapshot semantics: external ownership plus portable/reinstallable/snapshot/local-only state.
- [x] Generate a read-only rehydration plan without executing installers or arbitrary shell commands.
- [x] Split rehydration gaps into missing binary/config/secret, externally managed, and unsupported states.
- [x] Add initial declarative recipes for Engram and Context7 plus verified gentle-ai manager routes.
- [ ] Add verified acquisition recipes and adapter-managed installs resource by resource.
- [ ] Preserve unsupported native resources as opaque, exportable target extensions instead of flattening or deleting them.
- [ ] Report translation quality as exact, degraded, target-only, or unsupported.
- [ ] Represent custom agents/chat modes as more than persona: instructions, model policy, tool policy, and handoffs.
- [ ] Keep agentic workflows as skills/procedures unless the runtime guarantees deterministic execution.
- [ ] Treat playbooks as an imported skill/procedure shape until a stable cross-harness contract emerges.
- [ ] Allow verified adapter knowledge, model inference, and external research to coexist with explicit provenance.

## P9 — Agent-facing Gentlesmith MCP

- [ ] Design Gentlesmith MCP server as a controlled mutation interface, not a raw filesystem editor.
- [ ] Start read-only: `read_active_profiles`, `list_profile_resources`, `explain_profile_gaps`.
- [ ] Add write tools only after audit/approval exists: `add_rule`, `update_workflow`, `add_capability_to_profile`.
- [ ] Require audit log and explicit user confirmation for profile mutations made through an agent.
- [ ] Keep this behind the CLI/TUI foundation; do not let MCP-server scope delay `status`, export privacy, scan/import, or preview-linked apply UX.

## Later — Profile evaluation

- [x] Add `gentlesmith patch` CLI bundle flow for adapting installed skills or free-form ideas into profile fragments.
- [x] Make `gentlesmith export` produce catalogable profile specs with source fragments and target applicability.
- [x] Add `gentlesmith patch` to Browse/TUI as a self-contained guided flow.
- [x] Add local Profile v1 comparison across two profile specs.
- [ ] Explore profile benchmarking: run the same prompts against multiple profiles and compare behavior, friction, and token cost.


## Near-term UX correction

- [x] Reorder public docs around `scan → import → status/inspect → preview-linked, exact-hash apply`.
- [x] Add `gentlesmith status` showing target/agent, active profile, destination, sync state, and warnings.
- [ ] Add a simple `gentlesmith upgrade` lifecycle command for future installed-version transitions.
- [ ] Prepare a concise gentle-ai maintainer proposal around namespace and companion CLI status.
