import { basename, dirname, isAbsolute, join } from "node:path";

export const RULES_CHECKED_AT = "2026-12-06";

export type AgentId = "claude-code" | "codex" | "opencode";
export type ArtifactKind = "instructions" | "rule" | "settings" | "mcp" | "skill" | "subagent";
export type LoadScope = "managed" | "user" | "project" | "project_local" | "directory";
export type Discovery =
  | "fixed"
  | "glob"
  | "walk_root_to_cwd"
  | "walk_up_to_project_root"
  | "walk_up_to_fs_root"
  | "subtree_lazy";
export type PerDirSelection = "all" | "first_match";
export type LoadTiming = "eager" | "lazy_on_file_access" | "metadata_eager_body_lazy";
export type MergeKind = "concat" | "override_key" | "deep_merge" | "whole_entry" | "namespace_both" | "later_registration";
export type LoadStatus = "loaded" | "skipped" | "lazy" | "truncated" | "not_present";

export interface LoadRuleSource {
  url: string;
  checkedAt: string;
}

export interface LoadRuleLimits {
  maxBytes: number;
  scope: "per_file" | "combined";
  group?: string;
  label: string;
}

export interface LoadRule {
  id: string;
  agent: AgentId;
  artifactKind: ArtifactKind;
  scope: LoadScope;
  pathPatterns: string[];
  discovery: Discovery;
  rootMarkers?: string[];
  perDirSelection?: PerDirSelection;
  skipEmpty?: boolean;
  fallbackOf?: string[];
  loadTiming: LoadTiming;
  activation?: "paths_frontmatter";
  imports?: { maxDepth: number };
  subtree?: "lazy" | "ignored";
  merge: MergeKind;
  orderKey: number;
  limits?: LoadRuleLimits;
  platforms?: string[];
  whenEnv?: string;
  note?: string;
  source: LoadRuleSource;
}

export interface EnvRelocatable {
  env: string[];
  default: string;
}

export interface AgentLoadSpec {
  agent: AgentId;
  label: string;
  configHome: EnvRelocatable;
  vars?: Record<string, EnvRelocatable>;
  rules: LoadRule[];
}

export interface LoadMapFsStat {
  kind: "file" | "dir";
  size: number;
  realPath: string;
}

export interface LoadMapFs {
  stat(path: string): LoadMapFsStat | null;
  listDir(path: string): string[];
  readText(path: string): string | null;
}

export interface LoadContext {
  home: string;
  cwd: string;
  env: Record<string, string | undefined>;
  platform: string;
  systemRoot?: string;
}

export interface LoadMapEntry {
  agent: AgentId;
  ruleId: string;
  artifactKind: ArtifactKind;
  scope: LoadScope;
  path: string;
  resolvedPath?: string;
  present: boolean;
  order: number;
  loadTiming: LoadTiming;
  sizeBytes?: number;
  loadedBytes?: number;
  status: LoadStatus;
  reason?: string;
  source: string;
}

export interface LoadMapAgent {
  id: AgentId;
  label: string;
  configHome: string;
  configHomeSource: string;
  projectRoot: string | null;
}

export interface ResolvedLoadMap {
  agents: LoadMapAgent[];
  entries: LoadMapEntry[];
}

interface Draft extends Omit<LoadMapEntry, "order"> {
  rule: LoadRule;
}

export function resolveLoadMap(specs: AgentLoadSpec[], fs: LoadMapFs, context: LoadContext): ResolvedLoadMap {
  const agents: LoadMapAgent[] = [];
  const entries: LoadMapEntry[] = [];
  for (const spec of specs) {
    const resolved = resolveAgent(spec, fs, context);
    agents.push(resolved.agent);
    entries.push(...resolved.entries);
  }
  return { agents, entries };
}

function relocate(value: EnvRelocatable, env: LoadContext["env"], vars: Record<string, string>): { path: string; source: string } {
  for (const name of value.env) {
    const candidate = env[name];
    if (candidate) return { path: candidate, source: `env:${name}` };
  }
  return { path: substitute(value.default, vars), source: "default" };
}

function resolveAgent(spec: AgentLoadSpec, fs: LoadMapFs, context: LoadContext) {
  const projectRoot = findMarkerRoot(fs, context.cwd, [".git"]);
  const vars: Record<string, string> = {
    HOME: context.home,
    CWD: context.cwd,
    PROJECT_ROOT: projectRoot ?? context.cwd,
    SYSTEM_ROOT: context.systemRoot && context.systemRoot !== "/" ? context.systemRoot : "",
  };
  const configHome = relocate(spec.configHome, context.env, vars);
  vars.CONFIG_HOME = configHome.path;
  for (const [name, value] of Object.entries(spec.vars ?? {})) vars[name] = relocate(value, context.env, vars).path;
  for (const [name, value] of Object.entries(context.env)) if (value) vars[`ENV:${name}`] = value;

  const drafts: Draft[] = [];
  const loadedByRule = new Map<string, Draft[]>();
  const claimed = new Map<string, Draft>();
  for (const rule of spec.rules) {
    if (rule.platforms && !rule.platforms.includes(context.platform)) continue;
    if (rule.whenEnv && !context.env[rule.whenEnv]) continue;
    const ruleDrafts = resolveRule(spec, rule, fs, context, vars);
    for (const item of ruleDrafts) {
      if (!item.present) continue;
      const key = `${item.artifactKind}:${item.resolvedPath ?? item.path}`;
      const owner = claimed.get(key);
      if (owner) markSkipped(item, `same file already counted as ${owner.scope} ${owner.artifactKind}`);
      else claimed.set(key, item);
    }
    applyFallback(rule, ruleDrafts, loadedByRule);
    loadedByRule.set(rule.id, ruleDrafts.filter((draft) => draft.status === "loaded"));
    drafts.push(...ruleDrafts);
  }

  const ordered = drafts
    .map((draft, index) => ({ draft, index }))
    .sort((a, b) => a.draft.rule.orderKey - b.draft.rule.orderKey || a.index - b.index)
    .map(({ draft }) => draft);
  const expanded = expandImports(ordered, fs, context);
  applyLimits(expanded);

  return {
    agent: { id: spec.agent, label: spec.label, configHome: configHome.path, configHomeSource: configHome.source, projectRoot },
    entries: expanded.map(({ rule: _rule, ...entry }, index) => ({ ...entry, order: index + 1 })),
  };
}

function resolveRule(spec: AgentLoadSpec, rule: LoadRule, fs: LoadMapFs, context: LoadContext, vars: Record<string, string>): Draft[] {
  if (rule.discovery === "subtree_lazy") {
    return rule.pathPatterns.map((pattern) => draft(rule, substitute(pattern, vars), {
      present: false,
      status: rule.subtree === "ignored" ? "skipped" : "lazy",
      reason: rule.note,
    }));
  }

  const dirs = discoveryDirs(rule, fs, context);
  const out: Draft[] = [];
  for (const dir of dirs) {
    const group: Draft[] = [];
    for (const pattern of rule.pathPatterns) {
      for (const path of expandGlob(fs, substitute(pattern, { ...vars, DIR: dir ?? "" }))) {
        const stat = fs.stat(path);
        if (!stat || stat.kind !== "file") continue;
        group.push(presentDraft(rule, path, stat, fs));
      }
    }
    if (rule.perDirSelection === "first_match") selectFirst(spec, rule, group);
    else if (rule.skipEmpty) for (const item of group) if (item.sizeBytes === 0) markSkipped(item, "empty file");
    out.push(...group);
  }

  if (out.length > 0) return out;
  if (rule.discovery === "fixed") {
    return rule.pathPatterns.map((pattern) => draft(rule, substitute(pattern, vars), { present: false, status: "not_present" }));
  }
  const walked = rule.discovery === "glob" ? undefined : `not found in ${dirs.length} director${dirs.length === 1 ? "y" : "ies"}`;
  return rule.pathPatterns.map((pattern) => draft(rule, substitute(pattern, vars), { present: false, status: "not_present", reason: walked }));
}

function draft(rule: LoadRule, path: string, extra: Partial<Draft> & Pick<Draft, "present" | "status">): Draft {
  return {
    agent: rule.agent,
    ruleId: rule.id,
    artifactKind: rule.artifactKind,
    scope: rule.scope,
    path,
    loadTiming: rule.loadTiming,
    source: rule.source.url,
    rule,
    ...extra,
  };
}

function presentDraft(rule: LoadRule, path: string, stat: LoadMapFsStat, fs: LoadMapFs): Draft {
  const entry = draft(rule, path, { present: true, status: "loaded", sizeBytes: stat.size });
  if (stat.realPath !== path) entry.resolvedPath = stat.realPath;
  if (rule.loadTiming === "metadata_eager_body_lazy") entry.reason = "name and description load eagerly; body loads on use";
  if (rule.activation === "paths_frontmatter" && hasPathsFrontmatter(fs.readText(path) ?? "")) {
    entry.status = "lazy";
    entry.loadTiming = "lazy_on_file_access";
    entry.reason = "has paths: frontmatter; loads when a matching file is accessed";
  }
  return entry;
}

function selectFirst(spec: AgentLoadSpec, rule: LoadRule, group: Draft[]): void {
  const winner = group.find((item) => !rule.skipEmpty || item.sizeBytes !== 0);
  for (const item of group) {
    if (item === winner) continue;
    if (rule.skipEmpty && item.sizeBytes === 0) markSkipped(item, "empty file");
    else if (winner) markSkipped(item, `${spec.label} reads one file per directory: ${basename(winner.path)} wins`);
  }
}

function markSkipped(item: Draft, reason: string): void {
  item.status = "skipped";
  item.reason = reason;
}

function applyFallback(rule: LoadRule, drafts: Draft[], loadedByRule: Map<string, Draft[]>): void {
  if (!rule.fallbackOf) return;
  const winner = rule.fallbackOf.flatMap((id) => loadedByRule.get(id) ?? [])[0];
  if (!winner) return;
  for (const item of drafts) {
    if (item.present && item.status !== "skipped") markSkipped(item, `${basename(item.path)} ignored: ${basename(winner.path)} present`);
  }
}

function discoveryDirs(rule: LoadRule, fs: LoadMapFs, context: LoadContext): Array<string | undefined> {
  const ancestors = ancestorsOf(context.cwd);
  switch (rule.discovery) {
    case "walk_root_to_cwd": {
      if (!rule.rootMarkers) return [...ancestors].reverse();
      const root = findMarkerRoot(fs, context.cwd, rule.rootMarkers);
      if (!root) return [context.cwd];
      return ancestors.slice(0, ancestors.indexOf(root) + 1).reverse();
    }
    case "walk_up_to_project_root": {
      const root = findMarkerRoot(fs, context.cwd, rule.rootMarkers ?? [".git"]) ?? context.cwd;
      return ancestors.slice(0, ancestors.indexOf(root) + 1);
    }
    case "walk_up_to_fs_root": {
      if (context.cwd.startsWith(`${context.home}/`)) return ancestors.slice(0, ancestors.indexOf(context.home));
      const root = findMarkerRoot(fs, context.cwd, rule.rootMarkers ?? [".git"]);
      return root ? ancestors.slice(0, ancestors.indexOf(root) + 1) : ancestors;
    }
    default:
      return [undefined];
  }
}

function ancestorsOf(path: string): string[] {
  const out = [path];
  for (let dir = dirname(path); dir !== out[out.length - 1]; dir = dirname(dir)) out.push(dir);
  return out;
}

function findMarkerRoot(fs: LoadMapFs, cwd: string, markers: string[]): string | null {
  for (const dir of ancestorsOf(cwd)) {
    if (markers.some((marker) => fs.stat(join(dir, marker)))) return dir;
  }
  return null;
}

function substitute(pattern: string, vars: Record<string, string>): string {
  return pattern.replace(/\$\{([A-Z_:]+)\}/g, (match, name: string) => (name in vars ? vars[name] : match));
}

function expandGlob(fs: LoadMapFs, pattern: string): string[] {
  if (!/[*?]/.test(pattern)) return [pattern];
  const parts = pattern.split("/").filter(Boolean);
  const out = new Set<string>();
  const seenDirs = new Set<string>();
  const visit = (dir: string, index: number): void => {
    if (index === parts.length) {
      out.add(dir);
      return;
    }
    const part = parts[index];
    if (part === "**") {
      const stat = fs.stat(dir);
      if (!stat || stat.kind !== "dir" || seenDirs.has(`${stat.realPath}:${index}`)) return;
      seenDirs.add(`${stat.realPath}:${index}`);
      visit(dir, index + 1);
      for (const name of fs.listDir(dir)) {
        const child = join(dir, name);
        if (fs.stat(child)?.kind === "dir") visit(child, index);
      }
      return;
    }
    if (!/[*?]/.test(part)) {
      visit(join(dir, part), index + 1);
      return;
    }
    const matcher = globSegment(part);
    for (const name of fs.listDir(dir)) if (matcher.test(name)) visit(join(dir, name), index + 1);
  };
  visit("/", 0);
  return [...out].sort();
}

function globSegment(part: string): RegExp {
  const escaped = part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

function hasPathsFrontmatter(text: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return Boolean(match && /^paths\s*:/m.test(match[1]));
}

export function extractImports(text: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const visible = line.replace(/(`+)[\s\S]*?\1/g, "");
    for (const match of visible.matchAll(/(?:^|\s)@(\S+)/g)) {
      const path = match[1].replace(/[.,;:!?)\]]+$/, "");
      if (path) out.push(path);
    }
  }
  return out;
}

function expandImports(drafts: Draft[], fs: LoadMapFs, context: LoadContext): Draft[] {
  const out: Draft[] = [];
  for (const item of drafts) {
    out.push(item);
    const maxDepth = item.rule.imports?.maxDepth;
    if (maxDepth === undefined || item.status !== "loaded") continue;
    collectImports(item, item, 1, maxDepth, new Set([item.resolvedPath ?? item.path]), fs, context, out);
  }
  return out;
}

function collectImports(
  root: Draft, importer: Draft, depth: number, maxDepth: number,
  seen: Set<string>, fs: LoadMapFs, context: LoadContext, out: Draft[],
): void {
  for (const target of extractImports(fs.readText(importer.path) ?? "")) {
    const path = target.startsWith("~/") ? join(context.home, target.slice(2))
      : isAbsolute(target) ? target : join(dirname(importer.path), target);
    const stat = fs.stat(path);
    if (stat?.kind === "dir") continue;
    const key = stat?.realPath ?? path;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry: Draft = {
      ...root,
      path,
      resolvedPath: stat && stat.realPath !== path ? stat.realPath : undefined,
      present: Boolean(stat),
      sizeBytes: stat?.size,
      status: "loaded",
      reason: `imported by ${importer.path} (depth ${depth})`,
    };
    if (!entry.resolvedPath) delete entry.resolvedPath;
    if (!stat) {
      delete entry.sizeBytes;
      out.push({ ...entry, status: "not_present", reason: `import target missing; referenced by ${importer.path}` });
      continue;
    }
    if (depth > maxDepth) {
      out.push({ ...entry, status: "skipped", reason: `import depth limit ${maxDepth} exceeded; referenced by ${importer.path}` });
      continue;
    }
    out.push(entry);
    collectImports(root, entry, depth + 1, maxDepth, seen, fs, context, out);
  }
}

function applyLimits(drafts: Draft[]): void {
  const totals = new Map<string, number>();
  for (const item of drafts) {
    const limits = item.rule.limits;
    if (!limits || item.status !== "loaded" || item.sizeBytes === undefined) continue;
    if (limits.scope === "per_file") {
      if (item.sizeBytes > limits.maxBytes) markSkipped(item, `exceeds ${limits.label} per-file limit`);
      continue;
    }
    const group = limits.group ?? item.rule.id;
    const used = totals.get(group) ?? 0;
    if (used >= limits.maxBytes) {
      markSkipped(item, `exceeds combined ${limits.label} cap`);
    } else if (used + item.sizeBytes > limits.maxBytes) {
      item.status = "truncated";
      item.loadedBytes = limits.maxBytes - used;
      item.reason = `exceeds combined ${limits.label} cap; ${item.loadedBytes} of ${item.sizeBytes} bytes kept`;
    }
    totals.set(group, used + item.sizeBytes);
  }
}
