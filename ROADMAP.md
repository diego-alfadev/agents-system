# Roadmap — gentlesmith

Goal: make gentlesmith the portable harness-profile layer for AI coding agents.

## North Star

Gentlesmith is not only a persona or prompt manager. A useful agent profile must describe:

- **Behavior** — personas, rules, workflows, prompts, context, and skill references.
- **Capabilities** — MCP servers, tools, commands, hooks, memory providers, and agent-specific integrations.
- **Environment contract** — required env vars, secret references, local paths, privacy boundaries, and portability warnings.

The near-term product must optimize for **time-to-value under 5 minutes**: scan the user's current setup, explain what was found, create a reviewable modular profile, preview what will change, and then apply safely.

Strategic rule: first model capabilities as first-class profile resources, then automate adapter-specific writes. Do not build broad "scan everything" or MCP-server automation before the profile model and safety checks can represent what they discover or mutate.

## Current progress — 2026-06-21

**Estimated completion toward a useful public beta: 80%.**

This percentage measures the product loop, not the number of checked boxes:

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

1. **Stabilize the Jarvis human golden** — finalize the intended profile and set gentle-ai to unmanaged/custom persona mode before any sync.
2. **Task-risk engine policy** — recommend quality for whole-harness migration, probe model routability, and extend usage telemetry beyond OpenCode.
3. **Rehydration detail** — split gaps into missing binary, missing config, externally managed, and adapter-installable; add verified recipes one resource at a time.
4. **Native capability preservation** — retain target-only resources and report exact/degraded/unsupported translation instead of flattening them.
5. **Unified TUI path** — make the default `gentlesmith` command cover scan, assess, forge, inspect, preview, capability gaps, and engine configuration.

The first three iterations should produce a trustworthy end-to-end dogfood result. The remaining two turn that result into the public beta experience.

## P0 — Forge-first runtime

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
- [x] README quickstart leads with `gentlesmith forge`.
- [x] Docs clarify multi-profile behavior: targets bind to profiles; profiles can exist without being synced.

## P1 — Gentle-ai and OpenCode alignment

- [x] gentle-ai/toolchain discovery runs under the hood.
- [x] Integration fragments exist for Engram, Context7, and SDD.
- [x] OpenCode sync registers Gentlesmith profiles as selectable primary agents.
- [x] `apply <profile>` sets OpenCode `default_agent` to the selected Gentlesmith profile.
- [x] Contract states gentlesmith must not touch `gentle-orchestrator` or `sdd-*`.
- [ ] Validate OpenCode selectable profiles in a real OpenCode session.

## P2 — Browse cockpit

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
- [ ] Confirm skills.sh global storage and CLI behavior before deeper integration.
- [ ] Decide whether skills should be installed by gentlesmith or delegated to gentle-ai when available.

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
- [x] Wire Profile v1 into `sync` for managed-block/prepend targets after surrounding WIP is reviewed.
- [ ] Wire Profile v1 into per-fragment/OpenCode sync modes or document why adapters stay legacy.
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
- [x] Start normalizing observable engine events with privacy-safe OpenCode steps/tool names plus model, duration, tokens, and errors.
- [ ] Extend structured activity capture to Codex, Claude Code, and Gemini CLI adapters.
- [x] Start validating model claims against deterministic ownership and migration-safety evidence.
- [x] Generate an atomic, reviewable Profile v1 draft with selected detected capabilities, unresolved capability gaps, private/local assumptions, and isolated previews per target.
- [ ] Keep scan output safe by default: never persist secret values, only references such as `${env:KEY}`.
- [x] Add a short success path: `scan` → `import jarvis`.
- [ ] Add a full short success path: `scan/import` → `status` → `v1 inspect` → preview apply.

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
- [ ] Keep this behind the CLI/TUI foundation; do not let MCP-server scope delay `sync`, `status`, export privacy, or scan UX.

## Later — Profile evaluation

- [x] Add `gentlesmith patch` CLI bundle flow for adapting installed skills or free-form ideas into profile fragments.
- [x] Make `gentlesmith export` produce catalogable profile specs with source fragments and target applicability.
- [x] Add `gentlesmith patch` to Browse/TUI as a self-contained guided flow.
- [ ] Add local export comparison across two profile specs.
- [ ] Explore profile benchmarking: run the same prompts against multiple profiles and compare behavior, friction, and token cost.


## Near-term UX correction

- [x] Reorder docs/TUI around `forge --from-agents → inspect/export → sync preview → sync --apply`.
- [x] Add `gentlesmith status` showing target/agent, active profile, destination, sync state, and warnings.
- [ ] Add a simple `gentlesmith upgrade` lifecycle command; keep `migrate` as legacy import.
- [ ] Prepare a concise gentle-ai maintainer proposal around namespace and companion CLI status.
