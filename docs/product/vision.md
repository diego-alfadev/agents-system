# Gentlesmith product vision

Status: draft, 2026-12-06. Supersedes the North Star section of `ROADMAP.md` once accepted.

## In one paragraph

**Gentlesmith is the workshop for your agent harness.** It tells you where your setup stands: what each agent actually loads, where it comes from, what is redundant, what conflicts and what is unsafe. It lets you equip and switch complete loadouts without breaking anything. It then shows you, with evidence, how each change affects agent behavior.

## Who it is for

Developers who use several coding agents (Claude Code, Codex, OpenCode, Cursor, VS Code agents) and want one controlled setup across them.

## The pain we start from

- You cannot tell where your setup stands.
- You do not know how a change will affect the agent. Even two edited lines in a large system prompt have an unknown cost.
- You miss redundancies, errors and security problems.
- You are not sure what to add or remove.
- When you install a harness tool such as gentle-ai, you cannot bound what it will touch and where, and you have no safe way to roll it back or clean it up.
- An MCP server or skill ends up half-installed in one agent, or it does not convince you and you want it gone. Covering every such case deterministically is too costly; inference has to help diagnose it.

## Three pillars, in delivery order

| # | Pillar | Promise | Role |
|---|---|---|---|
| A | **Advisor / dissector** | Diagnose a harness: what loads, from which scope, with what precedence and token cost, who owns each block, what conflicts, what is unsafe. Recommend changes, each citing what it rests on. | Entry point: useful on day one without changing anything |
| B | **Loadouts** | Compose persona, rules, skills and agents into profiles. Equip them and switch them per task across agents, with preview, apply and undo. | Flagship |
| C | **Test bench** | Run the same tasks against different builds and compare cost, tokens, turns, tools and steps. | Differentiator; also a gift to the gentle-ai community |

The pillars reinforce each other. The advisor recommends, the loadout equips, the bench proves.

### A. Advisor / dissector

- **Deterministic core:** ownership detection, load order, scopes, file identity, secrets detection. These must be exact.
- **Inference on top:** interpreting each setup, explaining it and proposing changes. This adapts to cases the repository cannot cover deterministically.
- **Grounded opinion:** model opinion is acceptable and often desirable, as long as each recommendation states its basis. Prefer authoritative, current sources, such as each vendor's documentation MCP (for example, Claude's docs for the Claude harness) or Context7 for libraries.
- **Dissecting gentle-ai:** explain what gentle-ai installs, piece by piece, for users who want a lighter or more understandable setup. Removing a gentle-ai piece always goes through gentle-ai's own switches, never by editing its managed blocks.

### B. Loadouts

- A profile is a loadout: slots for persona, rules, workflow, memory and tools.
- **Proximity layers** decide how close an asset sits to the agent:

  | Layer | In the prompt | Context cost | Today |
  |---|---|---|---|
  | Embedded | Full text | High | `embed` |
  | Mentioned | "use X when…" | Low | `mention` |
  | Referenced | A path to read on demand | Minimal | missing |
  | Available | Nothing; installed only | Zero | `none` |

- **Applying is pluggable.** Gentlesmith decides *what* configuration you want; the writer is interchangeable: Gentlesmith's ownership-safe writer (current), each tool's native format, or gentle-ai if it exposes a way to apply third-party content (unverified).
- **Native switchers.** A loadout maps onto each tool's own switcher: Claude output styles and subagents, OpenCode agents, VS Code custom agents, Codex `--profile` overlays.
- Gentlesmith does not compete on copying rules to many tools. Where a standard exists (AGENTS.md) or the user already uses a sync tool, adopt it.

### C. Test bench

- Same tasks, several builds, several runs per build (model output varies).
- First metrics: cost, tokens, turns, tool calls, steps taken.
- Later: comparing reasoning where the model exposes it. Built on top of a good bench, not before it.
- Show the cost forecast before any run; runs spend the user's plan or API budget.
- Seed: the Phase 1 pilot simulation already ran real agents headless and stored evidence, at about $0.10–0.35 per run.

## Relationship with gentle-ai

**Independent, with strong synergy.** Gentlesmith sits on top of gentle-ai, not beside it.

| gentle-ai owns | Gentlesmith owns |
|---|---|
| Infrastructure: orchestration, ODD, memory, MCP tools, model assignment, agent setup | The user layer: persona and loadouts, diagnosis, evidence about behavior |

- **The adapter:** gentle-ai's `--persona custom` mode leaves the persona unmanaged on purpose. Gentlesmith manages that slot. This needs nothing new from gentle-ai, and it survives changes to gentle-ai's internal formats.
- **The gift:** the test bench answers a question the gentle-ai community already has: what does a small change to a large system prompt cost? Offer it once there is something to show.
- **The ask, later:** a formal integration point, for example the installer suggesting Gentlesmith when the user picks `custom`, plus a stable ownership contract (see `GENTLE_AI_CONTRACT.md`).
- **Vaccination:** never depend on gentle-ai internals for core features. gentle-ai shipped 4.0, 5.0 and 5.1 between 1 Oct and 27 Nov 2026, and 5.1 temporarily blocked Gentlesmith writes until per-file admission landed.

## Ecosystem: allies and building blocks

gentle-ai is the first ally, not the only one. Before building a capability, check whether an existing project can act as a partner or a dependency:

| Need | Candidate | Possible role |
|---|---|---|
| Translating a loadout into each tool's format | rulesync, ruler | Format library behind Gentlesmith's ownership-safe writer |
| Static checks for the advisor | agnix and similar linters | Rule engine the advisor runs and explains |
| Installing skills and MCP servers | dotagents, Vercel skills, vendor marketplaces | Installers that loadouts call instead of reimplementing |
| Behavior runs for Claude | `claude plugin eval` | Engine for the Claude side of the bench |
| Memory slot | Engram, Mem0, Synaptic | Items a loadout equips |

### Synaptic: a sibling, not just a dependency

[Synaptic](https://github.com/diego-alfadev/synaptic-core) is a knowledge and memory layer from the same authors. It also deploys part of its own harness into the target agent. Because both tools can change on both sides, the integration can be designed rather than worked around. It runs in phases:

1. **Spike:** map what Synaptic deploys into each agent and how Gentlesmith's ownership model sees it today.
2. **Coexistence:** Synaptic's deployed harness and Gentlesmith loadouts share the same files safely, with a contract agreed on both sides.
3. **Knowledge-only mode:** a minified Synaptic that acts purely as a knowledge layer with no harness of its own, equipped as a memory item by a loadout. Simpler, because it is memory only.
4. **Audit:** the advisor audits how Synaptic deploys and feeds corrections back into Synaptic.

Prefer using a project as a library or a delegate over cloning it. Every candidate needs a license, maintenance and API-stability check before adoption.

## Market, December 2026

| Area | State | Implication |
|---|---|---|
| Copying rules to many agents | Crowded: ruler, rulesync, AGENTS.md standard | Do not compete; adopt |
| Installing skills, subagents, plugins | Native: Claude and Codex marketplaces, Vercel skills, Sentry dotagents | Use, do not rebuild |
| Personas and task agents | Native per tool, each separate | Coordinate them across tools |
| Static audit of instructions | Native in Claude Code (`/doctor prompt-audit`), plus linters such as agnix | Win by covering all agents, not just Claude |
| Behavior evidence for personal configs | Gap: `claude plugin eval` covers plugins only and excludes personal settings | Pillar C |
| Explaining what loads, across agents and owners | Gap | Pillar A |
| Several managers writing the same files safely | Gap; Gentlesmith already does it | Existing advantage |
| Switching whole loadouts across agents | Gap | Pillar B |
| Gamified builders | One tiny prototype, no demand signal | Interface idea, not the product |

Sources and the full landscape table: Engram topic `product/sota-landscape-2026-12`; primary links include https://github.com/intellectronica/ruler, https://github.com/dyoshikawa/rulesync, https://code.claude.com/docs/en/plugin-evals, https://code.claude.com/docs/en/output-styles.md, https://opencode.ai/docs/agents, https://code.visualstudio.com/docs/agent-customization/custom-agents, https://developers.openai.com/codex/config-advanced, https://github.com/Gentleman-Programming/gentle-ai.

## Interface direction

An RPG-style inventory: "build and equip your agent".

| RPG | Gentlesmith |
|---|---|
| Character | An agent |
| Build / loadout | A profile |
| Items | Fragments, skills, subagents, MCP servers |
| Slots | Persona, rules, workflow, memory, tools |
| Carry distance (equipped, belt, backpack, chest) | Proximity layer (embedded, mentioned, referenced, available) |
| Character stats | Advisor diagnosis today; bench results later |
| Switching builds | Switching loadouts per task |

It is strong commercial framing and a natural view of pillar B. It is an interface over the product, not the product itself.

## Risks

1. **gentle-ai expands into user profiles.** Mitigation: own the custom slot, the dissector and the bench; be useful to their community.
2. **Platforms absorb Claude-only features.** Mitigation: every pillar works across agents.
3. **Tool formats keep changing.** Target adapters are a permanent maintenance cost; keep the deterministic surface small.
4. **Bench cost.** Runs spend user budget; always forecast first.
5. **Surface sprawl.** Today the CLI exposes more than 25 commands with overlapping paths. Each pillar needs one obvious entry point.

## Open decisions

- What the advisor's first diagnosis covers (scope, sources, security checks).
- Whether the bench starts with Claude only or with two agents.
- Whether to add the referenced proximity layer before or after the advisor.
- Which existing commands to hide or retire, and which of the nine open product points from the consolidation review (PR #25) still matter.
- When and how to approach the gentle-ai maintainers.
- Which ecosystem projects to adopt as libraries or delegates, after a license and stability check.
- When to run the Synaptic spike, and whether the knowledge-only mode lands in Synaptic before or after coexistence.
- Product name: a rename to **Agent Smith** is planned (a one-time cutover, no legacy compatibility). It fits the RPG framing and separates the identity from gentle-ai. The npm name `agent-smith` was free on 2026-12-06; possible conflicts with the film character's trademark are unchecked.
