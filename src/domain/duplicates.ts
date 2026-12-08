import type { BlockOwner, OwnedBlock } from "./block-ownership";
import type { AgentId, LoadScope } from "./load-rules";
import { findMarkdownH2ByteSections } from "./markdown-h2-sections";
import { redactForDisplay } from "./security-findings";
import { estimateTokens, readFrontmatter } from "./token-cost";

export type DuplicateScope = "same-agent" | "across-agents";

/** identity is the physical file (resolved symlink target); two paths with one identity are one file. */
interface Located {
  agent: AgentId;
  path: string;
  identity: string;
}

export interface SectionSource extends Located {
  bytes: Uint8Array;
  loadedBytes?: number;
  blocks?: OwnedBlock[];
}

export interface SkillSource extends Located {
  text: string;
}

/** target is the command line or URL, compared internally and never emitted. */
export interface McpSource extends Located {
  scope: LoadScope;
  name: string;
  target?: string;
  line?: number;
}

export interface SectionDuplicate {
  kind: "section";
  scope: DuplicateScope;
  agents: AgentId[];
  heading?: string;
  bytes: number;
  /** same-agent only: bytes the agent loads more than once. */
  repeatedBytes?: number;
  repeatedTokens?: number;
  occurrences: Array<{ agent: AgentId; path: string; startLine: number; endLine: number; owner?: BlockOwner }>;
}

export interface McpDuplicate {
  kind: "mcp-server";
  scope: DuplicateScope;
  rule: "same-name" | "same-target";
  agents: AgentId[];
  names: string[];
  occurrences: Array<{ agent: AgentId; path: string; scope: LoadScope; name: string; line?: number }>;
}

export interface SkillDuplicate {
  kind: "skill";
  scope: DuplicateScope;
  rule: "same-name" | "same-description" | "shared-trigger";
  agents: AgentId[];
  names: string[];
  triggers?: string[];
  occurrences: Array<{ agent: AgentId; path: string; name: string }>;
}

export type DuplicateGroup = SectionDuplicate | McpDuplicate | SkillDuplicate;

export interface DuplicateCounts {
  sections: number;
  mcpServers: number;
  skills: number;
  acrossAgents: number;
  repeatedBytes: number;
  repeatedTokens: number;
}

/** Shorter normalized sections are mostly placeholders ("## Notes / TBD") and only add noise. */
export const MIN_SECTION_BYTES = 80;

export interface SectionUnit {
  heading?: string;
  key: string;
  startByte: number;
  bytes: number;
  startLine: number;
  endLine: number;
}

/** The text before the first H2 and each H2 section, keeping only units fully inside loadedBytes.
 * key ignores blank lines, indentation and marker comments, so a managed copy matches a hand copy. */
export function sectionUnits(bytes: Uint8Array, loadedBytes?: number): SectionUnit[] {
  let sections;
  try {
    sections = findMarkdownH2ByteSections(bytes);
  } catch {
    return [];
  }
  const decoder = new TextDecoder();
  const limit = loadedBytes ?? bytes.byteLength;
  const ranges = [{ heading: undefined as string | undefined, start: 0, end: sections[0]?.start ?? bytes.byteLength }, ...sections.map((section) => ({ heading: section.heading.trim(), start: section.start, end: section.end }))];
  const units: SectionUnit[] = [];
  for (const range of ranges) {
    if (range.end <= range.start || range.end > limit) continue;
    const key = normalizeSection(decoder.decode(bytes.subarray(range.start, range.end)));
    if (!key) continue;
    units.push({ heading: range.heading, key, startByte: range.start, bytes: range.end - range.start, startLine: lineAt(bytes, range.start), endLine: lineAt(bytes, range.end - 1) });
  }
  return units;
}

/** Phrases of two or more words from an explicit "Trigger:" or "Triggers on:" clause, as written. */
export function triggerPhrases(description: string): string[] {
  const clause = /\btriggers?(?:\s+on)?\s*:\s*([\s\S]*?)(?:\.(?:\s|$)|$)/i.exec(description)?.[1] ?? "";
  return clause
    .split(/[,;]/)
    .map((phrase) => phrase.trim().replace(/^(?:or|and)\s+/i, "").replace(/^["'`]+|["'`.]+$/g, "").trim())
    .filter((phrase) => phrase.split(/\s+/).length >= 2);
}

export function findDuplicates(input: { sections: SectionSource[]; skills: SkillSource[]; mcpServers: McpSource[] }, options: { homeDir: string }): DuplicateGroup[] {
  const show = (text: string) => redactForDisplay(text, options.homeDir);
  return [...sectionGroups(input.sections, show), ...mcpGroups(input.mcpServers, show), ...skillGroups(input.skills, show)];
}

export function duplicateCounts(groups: DuplicateGroup[], agent: AgentId): DuplicateCounts {
  const counts: DuplicateCounts = { sections: 0, mcpServers: 0, skills: 0, acrossAgents: 0, repeatedBytes: 0, repeatedTokens: 0 };
  for (const group of groups) {
    if (!group.agents.includes(agent)) continue;
    if (group.scope === "across-agents") {
      counts.acrossAgents++;
      continue;
    }
    if (group.kind === "section") {
      counts.sections++;
      counts.repeatedBytes += group.repeatedBytes ?? 0;
    } else if (group.kind === "mcp-server") {
      counts.mcpServers++;
    } else {
      counts.skills++;
    }
  }
  counts.repeatedTokens = estimateTokens(counts.repeatedBytes);
  return counts;
}

interface Keyed<T> {
  item: T;
  agent: AgentId;
  identity: string;
  /** One place a thing is defined: two sites in one agent are a duplicate, even inside one file. */
  site: string;
}

/** Same-agent groups need two sites in one agent. An across-agents group needs two agents whose
 * files differ, so one file read by several agents is never reported. */
function group<T>(items: Keyed<T>[], keyOf: (item: T) => string | undefined, across: boolean): Array<{ scope: DuplicateScope; members: Keyed<T>[] }> {
  const byKey = new Map<string, Keyed<T>[]>();
  for (const keyed of items) {
    const key = keyOf(keyed.item);
    if (key === undefined) continue;
    const members = byKey.get(key) ?? [];
    // One agent reaching one site through two paths (a symlink) loads it once.
    if (members.some((member) => member.agent === keyed.agent && member.site === keyed.site)) continue;
    byKey.set(key, [...members, keyed]);
  }
  const groups: Array<{ scope: DuplicateScope; members: Keyed<T>[] }> = [];
  for (const members of byKey.values()) {
    const byAgent = new Map<AgentId, Keyed<T>[]>();
    for (const member of members) byAgent.set(member.agent, [...(byAgent.get(member.agent) ?? []), member]);
    for (const agentMembers of byAgent.values()) {
      if (new Set(agentMembers.map((member) => member.site)).size >= 2) groups.push({ scope: "same-agent", members: agentMembers });
    }
    const fileSets = new Set([...byAgent.values()].map((agentMembers) => [...new Set(agentMembers.map((member) => member.identity))].sort().join("\0")));
    if (across && byAgent.size >= 2 && fileSets.size >= 2) groups.push({ scope: "across-agents", members });
  }
  return groups;
}

function agentsOf(members: Array<{ agent: AgentId }>): AgentId[] {
  return [...new Set(members.map((member) => member.agent))];
}

function sectionGroups(sources: SectionSource[], show: (text: string) => string): SectionDuplicate[] {
  const units = sources.flatMap((source) => sectionUnits(source.bytes, source.loadedBytes)
    .filter((unit) => Buffer.byteLength(unit.key) >= MIN_SECTION_BYTES)
    .map((unit) => ({ item: { source, unit }, agent: source.agent, identity: source.identity, site: `${source.identity}\0${unit.startByte}` })));
  return group(units, ({ unit }) => unit.key, true).map(({ scope, members }) => {
    const first = members[0].item.unit;
    const repeated = first.bytes * (members.length - 1);
    return {
      kind: "section" as const,
      scope,
      agents: agentsOf(members),
      ...(first.heading === undefined ? {} : { heading: show(first.heading) }),
      bytes: first.bytes,
      ...(scope === "same-agent" ? { repeatedBytes: repeated, repeatedTokens: estimateTokens(repeated) } : {}),
      occurrences: members.map(({ item: { source, unit } }) => {
        const owner = source.blocks?.find((block) => block.startByte <= unit.startByte && unit.startByte < block.startByte + block.bytes)?.owner;
        return { agent: source.agent, path: source.path, startLine: unit.startLine, endLine: unit.endLine, ...(owner ? { owner } : {}) };
      }),
    };
  });
}

function mcpGroups(sources: McpSource[], show: (text: string) => string): McpDuplicate[] {
  const keyed = sources.map((source) => ({ item: source, agent: source.agent, identity: source.identity, site: `${source.identity}\0${source.scope}\0${source.name}` }));
  const build = (rule: McpDuplicate["rule"]) => ({ scope, members }: { scope: DuplicateScope; members: typeof keyed }): McpDuplicate => ({
    kind: "mcp-server",
    scope,
    rule,
    agents: agentsOf(members),
    names: [...new Set(members.map(({ item }) => show(item.name)))],
    occurrences: members.map(({ item }) => ({ agent: item.agent, path: item.path, scope: item.scope, name: show(item.name), ...(item.line === undefined ? {} : { line: item.line }) })),
  });
  const sameName = group(keyed, (item) => item.name, true).map(build("same-name"));
  const sameTarget = group(keyed, (item) => item.target, false)
    .filter(({ members }) => new Set(members.map(({ item }) => item.name)).size >= 2)
    .map(build("same-target"));
  return [...sameName, ...sameTarget];
}

function skillGroups(sources: SkillSource[], show: (text: string) => string): SkillDuplicate[] {
  const keyed = sources.map((source) => {
    const frontmatter = readFrontmatter(source.text);
    const name = frontmatter.name?.trim() || source.path.split(/[\\/]/).slice(-2, -1)[0] || source.path;
    const description = frontmatter.description?.trim() ?? "";
    return { item: { source, name, description }, agent: source.agent, identity: source.identity, site: source.identity };
  });
  const occurrence = ({ item }: (typeof keyed)[number]) => ({ agent: item.source.agent, path: item.source.path, name: show(item.name) });
  const build = (rule: SkillDuplicate["rule"], triggers?: string[]) => ({ scope, members }: { scope: DuplicateScope; members: typeof keyed }): SkillDuplicate => ({
    kind: "skill",
    scope,
    rule,
    agents: agentsOf(members),
    names: [...new Set(members.map(({ item }) => show(item.name)))],
    ...(triggers ? { triggers: triggers.map(show) } : {}),
    occurrences: members.map(occurrence),
  });
  const distinctNames = ({ members }: { members: typeof keyed }) => new Set(members.map(({ item }) => item.name)).size >= 2;
  const sameName = group(keyed, (item) => item.name, true).map(build("same-name"));
  const sameDescription = group(keyed, (item) => normalizeText(item.description) || undefined, false).filter(distinctNames).map(build("same-description"));

  // One group per set of skills, listing every phrase they share.
  const phrases = new Map<string, { shown: string; members: typeof keyed }>();
  for (const member of keyed) {
    for (const phrase of new Set(triggerPhrases(member.item.description))) {
      const key = normalizeText(phrase);
      const entry = phrases.get(key) ?? { shown: phrase, members: [] };
      entry.members.push(member);
      phrases.set(key, entry);
    }
  }
  const bySet = new Map<string, { scope: DuplicateScope; members: typeof keyed; triggers: string[] }>();
  for (const { shown, members } of phrases.values()) {
    for (const found of group(members, () => "", false).filter(distinctNames)) {
      const setKey = [found.members[0].agent, ...found.members.map((member) => member.site).sort()].join("\0");
      const entry = bySet.get(setKey) ?? { ...found, triggers: [] };
      entry.triggers.push(shown);
      bySet.set(setKey, entry);
    }
  }
  const sharedTrigger = [...bySet.values()].map(({ scope, members, triggers }) => build("shared-trigger", triggers)({ scope, members }));
  return [...sameName, ...sameDescription, ...sharedTrigger];
}

function normalizeSection(text: string): string {
  return text.split("\n")
    .map((line) => line.trim().replace(/\s+/g, " "))
    .filter((line) => line !== "" && !/^<!--.*-->$/.test(line))
    .join("\n");
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function lineAt(bytes: Uint8Array, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index++) if (bytes[index] === 0x0a) line++;
  return line;
}
