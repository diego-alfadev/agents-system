import type { LoadScope } from "./load-rules";
import { detectSecrets, redactSecrets } from "./secret-detection";

export type SecuritySeverity = "high" | "warning" | "info";
export type SecurityCategory = "secret" | "permission" | "hook" | "mcp" | "config";
export const SECURITY_SEVERITIES: readonly SecuritySeverity[] = ["high", "warning", "info"];

/** Findings carry key names, kinds and line numbers only; a secret value never enters a message. */
export interface SecurityFinding {
  severity: SecuritySeverity;
  category: SecurityCategory;
  code: string;
  line?: number;
  message: string;
  basis?: string;
}

const CLAUDE_SETTINGS = "https://code.claude.com/docs/en/settings-reference";
const CLAUDE_PERMISSIONS = "https://code.claude.com/docs/en/permissions";
const CLAUDE_HOOKS = "https://code.claude.com/docs/en/hooks";
const CLAUDE_MCP = "https://code.claude.com/docs/en/mcp";
const CODEX_CONFIG = "https://learn.chatgpt.com/docs/config-file/config-reference";
const CODEX_FULL_ACCESS = "https://github.com/openai/codex/blob/main/codex-rs/utils/approval-presets/src/lib.rs";
const OPENCODE_TOOLS = "https://opencode.ai/docs/tools/";
const OPENCODE_MCP = "https://opencode.ai/docs/mcp-servers/";

const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const ACTING_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "WebFetch", "Agent", "Monitor"]);
const ENV_REFERENCE = /^(?:\$\{[^}]+\}|\{env:[^}]+\})$/;
const NOT_A_VALUE = /^[`'"]*(?:\$|\{env:|<[^>]*>[`'"]*$|\.{3,}[`'"]*$)/;
const MAX_COMMAND = 200;

/** A known token shape is high. The key-name heuristic is a warning, and its references and
 * placeholders are skipped: on real configs it otherwise reports docs and env references. */
export function findSecrets(text: string): SecurityFinding[] {
  const detected = detectSecrets(text);
  const literals = detected.filter((item) => item.kind !== "inline-assignment");
  const findings: SecurityFinding[] = [];
  let end = -1;
  for (const item of literals) {
    if (item.start < end) continue;
    end = item.end;
    findings.push({ severity: "high", category: "secret", code: item.kind, line: item.line, message: `${item.kind} literal` });
  }
  for (const item of detected) {
    if (item.kind !== "inline-assignment" || NOT_A_VALUE.test(text.slice(item.start, item.end))) continue;
    if (literals.some((literal) => literal.start < item.end && item.start < literal.end)) continue;
    findings.push({ severity: "warning", category: "secret", code: item.kind, line: item.line, message: "possible secret assigned to a secret-named key (heuristic)" });
  }
  return findings.sort((left, right) => (left.line ?? 0) - (right.line ?? 0));
}

export function claudeSettingsFindings(settings: unknown, text: string, context: { scope: LoadScope; homeDir: string }): SecurityFinding[] {
  if (!isRecord(settings)) return [];
  const findings: SecurityFinding[] = [];
  const permissions = isRecord(settings.permissions) ? settings.permissions : {};
  if (permissions.defaultMode === "bypassPermissions") {
    const ignored = context.scope === "project" || context.scope === "project_local";
    findings.push(ignored
      ? { severity: "info", category: "permission", code: "bypass-default-mode-ignored", line: lineOf(text, '"defaultMode"'), message: "defaultMode bypassPermissions has no effect from a project settings file", basis: CLAUDE_SETTINGS }
      : { severity: "high", category: "permission", code: "bypass-default-mode", line: lineOf(text, '"defaultMode"'), message: "new sessions start in bypassPermissions: no tool asks for approval", basis: CLAUDE_SETTINGS });
  }
  if (settings.skipDangerousModePermissionPrompt === true) {
    findings.push({ severity: "warning", category: "permission", code: "skip-bypass-prompt", line: lineOf(text, '"skipDangerousModePermissionPrompt"'), message: "the confirmation before entering bypassPermissions is skipped", basis: CLAUDE_SETTINGS });
  }
  for (const rule of Array.isArray(permissions.allow) ? permissions.allow : []) {
    if (typeof rule !== "string") continue;
    const finding = classifyClaudeAllow(rule);
    if (finding) findings.push({ ...finding, message: redactForDisplay(finding.message, context.homeDir), line: lineOf(text, JSON.stringify(rule)) });
  }
  if (isRecord(settings.hooks)) {
    for (const [event, groups] of Object.entries(settings.hooks)) {
      for (const group of Array.isArray(groups) ? groups : []) {
        if (!isRecord(group)) continue;
        const where = redactForDisplay(typeof group.matcher === "string" && group.matcher ? `${event} [${group.matcher}]` : event, context.homeDir);
        for (const hook of Array.isArray(group.hooks) ? group.hooks : []) {
          if (!isRecord(hook)) continue;
          const message = hook.type === "command" && typeof hook.command === "string"
            ? `hook ${where} runs: ${redactForDisplay(hook.command, context.homeDir)}`
            : `hook ${where} (${redactForDisplay(String(hook.type ?? "unknown type"), context.homeDir)})`;
          findings.push({ severity: "info", category: "hook", code: "hook-command", line: lineOf(text, `"${event}"`), message, basis: CLAUDE_HOOKS });
        }
      }
    }
  }
  return findings;
}

function classifyClaudeAllow(rule: string): Omit<SecurityFinding, "line"> | undefined {
  const match = /^([^()]+?)(?:\((.*)\))?$/.exec(rule.trim());
  if (!match) return undefined;
  const [, tool, specifier] = match as unknown as [string, string, string | undefined];
  if (tool.includes("*") && !/^mcp__[^*]+?__/.test(tool)) {
    return { severity: "info", category: "permission", code: "inert-allow-glob", message: `allow rule ${rule} is an unanchored glob; Claude Code skips it`, basis: CLAUDE_PERMISSIONS };
  }
  const unscoped = specifier === undefined || specifier.trim() === "*";
  if (SHELL_TOOLS.has(tool) && unscoped) {
    return { severity: "high", category: "permission", code: "blanket-shell-allow", message: `allow rule ${rule} approves every ${tool} command`, basis: CLAUDE_PERMISSIONS };
  }
  if (ACTING_TOOLS.has(tool) && unscoped) {
    return { severity: "warning", category: "permission", code: "unscoped-tool-allow", message: `allow rule ${rule} approves every ${tool} use`, basis: CLAUDE_PERMISSIONS };
  }
  return undefined;
}

/** projectKeys are the paths a local-scope entry in ~/.claude.json may be keyed by, outermost first. */
export function claudeMcpFindings(config: unknown, text: string, context: { homeDir: string; projectKeys: string[]; scanValues: boolean }): SecurityFinding[] {
  if (!isRecord(config)) return [];
  const servers = { ...(isRecord(config.mcpServers) ? config.mcpServers : {}) };
  for (const key of new Set(context.projectKeys)) {
    const project = isRecord(config.projects) ? config.projects[key] : undefined;
    if (isRecord(project) && isRecord(project.mcpServers)) Object.assign(servers, project.mcpServers);
  }
  const findings: SecurityFinding[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (!isRecord(server)) continue;
    const env = isRecord(server.env) ? server.env : {};
    const headers = isRecord(server.headers) ? server.headers : {};
    findings.push(mcpServerFinding(name, {
      command: typeof server.command === "string" ? [server.command, ...stringList(server.args)] : undefined,
      url: typeof server.url === "string" ? server.url : undefined,
      env: Object.keys(env),
      headers: Object.keys(headers),
    }, lineOf(text, `"${name}"`), CLAUDE_MCP, context.homeDir));
    if (!context.scanValues) continue;
    for (const [label, values] of [["env", env], ["header", headers]] as const) {
      for (const [key, value] of Object.entries(values)) {
        if (typeof value !== "string" || ENV_REFERENCE.test(value) || detectSecrets(`${key}="${value}"`).length === 0) continue;
        const shown = redactForDisplay(`MCP server "${name}" ${label} ${key}`, context.homeDir);
        findings.push({ severity: "high", category: "secret", code: "mcp-literal-secret", line: lineOf(text, `"${name}"`), message: `${shown} holds a literal secret`, basis: CLAUDE_MCP });
      }
    }
  }
  return findings;
}

export function codexConfigFindings(config: unknown, text: string, context: { homeDir: string }): SecurityFinding[] {
  if (!isRecord(config)) return [];
  const findings: SecurityFinding[] = [];
  const approvalsOff = config.approval_policy === "never";
  const sandboxKey = config.sandbox_mode === "danger-full-access" ? "sandbox_mode" : config.default_permissions === ":danger-full-access" ? "default_permissions" : undefined;
  if (approvalsOff && sandboxKey) {
    findings.push({ severity: "high", category: "permission", code: "full-access", line: lineOf(text, "approval_policy"), message: "full access: approvals are off and the sandbox is disabled", basis: CODEX_FULL_ACCESS });
  } else if (sandboxKey) {
    findings.push({ severity: "high", category: "permission", code: "no-sandbox", line: lineOf(text, sandboxKey), message: `${sandboxKey} disables the sandbox (danger-full-access)`, basis: CODEX_FULL_ACCESS });
  } else if (approvalsOff) {
    findings.push({ severity: "warning", category: "permission", code: "approval-never", line: lineOf(text, "approval_policy"), message: "approval_policy never: commands run without asking inside the sandbox", basis: CODEX_CONFIG });
  }
  const notify = stringList(config.notify);
  if (notify.length > 0) {
    findings.push({ severity: "info", category: "hook", code: "notify-command", line: lineOf(text, "notify"), message: `notify runs: ${redactForDisplay(notify.join(" "), context.homeDir)}`, basis: CODEX_CONFIG });
  }
  for (const [name, server] of Object.entries(isRecord(config.mcp_servers) ? config.mcp_servers : {})) {
    if (!isRecord(server) || server.enabled === false) continue;
    findings.push(mcpServerFinding(name, {
      command: typeof server.command === "string" ? [server.command, ...stringList(server.args)] : undefined,
      url: typeof server.url === "string" ? server.url : undefined,
      env: isRecord(server.env) ? Object.keys(server.env) : [],
      headers: isRecord(server.http_headers) ? Object.keys(server.http_headers) : [],
    }, lineOf(text, `mcp_servers.${name}`), CODEX_CONFIG, context.homeDir));
  }
  const shellEnv = isRecord(config.shell_environment_policy) && isRecord(config.shell_environment_policy.set) ? Object.keys(config.shell_environment_policy.set) : [];
  if (shellEnv.length > 0) {
    findings.push({ severity: "info", category: "config", code: "shell-env-set", line: lineOf(text, "shell_environment_policy"), message: `shell commands get these variables set: ${redactForDisplay(shellEnv.join(", "), context.homeDir)}`, basis: CODEX_CONFIG });
  }
  return findings;
}

export function opencodeConfigFindings(config: unknown, text: string, context: { homeDir: string }): SecurityFinding[] {
  if (!isRecord(config)) return [];
  const findings: SecurityFinding[] = [];
  const permission = config.permission;
  if (permission === "allow") {
    findings.push({ severity: "high", category: "permission", code: "allow-everything", line: lineOf(text, '"permission"'), message: 'permission "allow" approves every tool without asking', basis: OPENCODE_TOOLS });
  } else if ((permission === undefined || isRecord(permission)) && !Array.isArray(config.permissions)) {
    const bash = isRecord(permission) ? permission.bash : undefined;
    if (bash === undefined || bash === "allow" || (isRecord(bash) && bash["*"] === "allow")) {
      findings.push({ severity: "warning", category: "permission", code: "shell-without-prompt", line: bash === undefined ? undefined : lineOf(text, '"bash"'), message: "bash runs without asking (a tool with no permission rule is allowed)", basis: OPENCODE_TOOLS });
    }
  }
  const mcp = isRecord(config.mcp) ? config.mcp : {};
  const servers = isRecord(mcp.servers) && mcp.type === undefined ? mcp.servers : mcp;
  for (const [name, server] of Object.entries(servers)) {
    if (!isRecord(server) || server.enabled === false) continue;
    findings.push(mcpServerFinding(name, {
      command: Array.isArray(server.command) ? stringList(server.command) : undefined,
      url: typeof server.url === "string" ? server.url : undefined,
      env: isRecord(server.environment) ? Object.keys(server.environment) : [],
      headers: isRecord(server.headers) ? Object.keys(server.headers) : [],
    }, lineOf(text, `"${name}"`), OPENCODE_MCP, context.homeDir));
  }
  return findings;
}

function mcpServerFinding(name: string, server: { command?: string[]; url?: string; env: string[]; headers: string[] }, line: number | undefined, basis: string, homeDir: string): SecurityFinding {
  const keys = (label: string, list: string[]) => list.length > 0 ? ` (${label}: ${redactForDisplay(list.join(", "), homeDir)})` : "";
  const shownName = redactForDisplay(name, homeDir);
  const message = server.command && server.command.length > 0
    ? `MCP server "${shownName}" runs: ${redactForDisplay(server.command.join(" "), homeDir)}${keys("env", server.env)}`
    : server.url
      ? `MCP server "${shownName}" connects to ${redactForDisplay(server.url, homeDir)}${keys("headers", server.headers)}`
      : `MCP server "${shownName}" has no command or url`;
  return { severity: "info", category: "mcp", code: "mcp-server", line, message, basis };
}

function redactForDisplay(command: string, homeDir: string): string {
  const shown = redactSecrets(command, { homeDir }).text.replace(/\s+/g, " ").trim();
  return shown.length > MAX_COMMAND ? `${shown.slice(0, MAX_COMMAND - 1)}…` : shown;
}

function lineOf(text: string, needle: string): number | undefined {
  const index = text.indexOf(needle);
  return index < 0 ? undefined : text.slice(0, index).split("\n").length;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
