import type { AgentId } from "./load-rules";

/** One server definition as written in one config location; definitions are never merged here,
 * so a name defined at two scopes stays visible as two definitions. */
export interface McpServerDefinition {
  name: string;
  /** Claude Code only: defined under ~/.claude.json projects[<path>] instead of the top level. */
  local: boolean;
  command?: string[];
  url?: string;
  env: Record<string, unknown>;
  headers: Record<string, unknown>;
}

/** projectKeys are the paths a Claude local-scope entry in ~/.claude.json may be keyed by, outermost first. */
export function mcpServerDefinitions(agent: AgentId, config: unknown, projectKeys: string[] = []): McpServerDefinition[] {
  if (!isRecord(config)) return [];
  switch (agent) {
    case "claude-code": {
      const definitions = Object.entries(isRecord(config.mcpServers) ? config.mcpServers : {}).flatMap(([name, server]) => claudeDefinition(name, server, false));
      for (const key of new Set(projectKeys)) {
        const project = isRecord(config.projects) ? config.projects[key] : undefined;
        if (!isRecord(project) || !isRecord(project.mcpServers)) continue;
        definitions.push(...Object.entries(project.mcpServers).flatMap(([name, server]) => claudeDefinition(name, server, true)));
      }
      return definitions;
    }
    case "codex":
      return Object.entries(isRecord(config.mcp_servers) ? config.mcp_servers : {}).flatMap(([name, server]) => {
        if (!isRecord(server) || server.enabled === false) return [];
        return [{
          name, local: false,
          command: typeof server.command === "string" ? [server.command, ...stringList(server.args)] : undefined,
          url: typeof server.url === "string" ? server.url : undefined,
          env: isRecord(server.env) ? server.env : {},
          headers: isRecord(server.http_headers) ? server.http_headers : {},
        }];
      });
    case "opencode": {
      const mcp = isRecord(config.mcp) ? config.mcp : {};
      const servers = isRecord(mcp.servers) && mcp.type === undefined ? mcp.servers : mcp;
      return Object.entries(servers).flatMap(([name, server]) => {
        if (!isRecord(server) || server.enabled === false) return [];
        return [{
          name, local: false,
          command: Array.isArray(server.command) ? stringList(server.command) : undefined,
          url: typeof server.url === "string" ? server.url : undefined,
          env: isRecord(server.environment) ? server.environment : {},
          headers: isRecord(server.headers) ? server.headers : {},
        }];
      });
    }
    default: {
      const unhandled: never = agent;
      throw new Error(`no MCP layout for agent ${String(unhandled)}`);
    }
  }
}

function claudeDefinition(name: string, server: unknown, local: boolean): McpServerDefinition[] {
  if (!isRecord(server)) return [];
  return [{
    name, local,
    command: typeof server.command === "string" ? [server.command, ...stringList(server.args)] : undefined,
    url: typeof server.url === "string" ? server.url : undefined,
    env: isRecord(server.env) ? server.env : {},
    headers: isRecord(server.headers) ? server.headers : {},
  }];
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
