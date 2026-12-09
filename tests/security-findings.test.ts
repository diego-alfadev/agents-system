import { describe, expect, test } from "bun:test";
import {
  claudeMcpFindings,
  claudeSettingsFindings,
  codexConfigFindings,
  findSecrets,
  opencodeConfigFindings,
  type SecurityFinding,
} from "../src/domain/security-findings";

const HOME = "/home/dev";
const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

const codes = (findings: SecurityFinding[]) => findings.map((item) => [item.severity, item.code]);
const json = (value: unknown) => JSON.stringify(value, null, 2);

describe("findSecrets", () => {
  test("reports a literal token as high with kind and line, without the value, once per value", () => {
    const findings = findSecrets(`intro\nAPI_TOKEN=${TOKEN}\n`);
    expect(findings).toEqual([expect.objectContaining({ severity: "high", category: "secret", code: "github-token", line: 2 })]);
    expect(JSON.stringify(findings)).not.toContain(TOKEN);
  });

  test("reports a secret-named assignment without a known token shape as a heuristic warning", () => {
    expect(findSecrets("DEPLOY_PASSWORD=hunter2hunter2")).toEqual([
      expect.objectContaining({ severity: "warning", category: "secret", code: "inline-assignment", line: 1 }),
    ]);
  });

  test("skips assignments whose value is a reference or a placeholder", () => {
    const text = [
      "- Token: `$COOLIFY_TOKEN`",
      'export SOME_SERVICE_API_KEY="..."',
      '"GEMINI_API_KEY": "${GEMINI_API_KEY:-}"',
      "API_TOKEN=$(cat ~/.token)",
      '"API_KEY": "{env:API_KEY}"',
      "SECRET=<your-secret>",
    ].join("\n");
    expect(findSecrets(text)).toEqual([]);
  });
});

describe("claudeSettingsFindings", () => {
  test("flags bypass default mode, the skipped prompt, blanket shell, unscoped tools and inert globs", () => {
    const settings = {
      skipDangerousModePermissionPrompt: true,
      permissions: { defaultMode: "bypassPermissions", allow: ["Bash(*)", "Write", "Bash(npm test)", "mcp__*", "mcp__github__get_*"] },
    };
    const text = json(settings);
    const findings = claudeSettingsFindings(settings, text, { scope: "user", homeDir: HOME });
    expect(codes(findings)).toEqual([
      ["high", "bypass-default-mode"],
      ["warning", "skip-bypass-prompt"],
      ["high", "blanket-shell-allow"],
      ["warning", "unscoped-tool-allow"],
      ["info", "inert-allow-glob"],
    ]);
    expect(findings[0]!.line).toBe(text.split("\n").findIndex((line) => line.includes("defaultMode")) + 1);
    expect(findings.every((item) => item.basis?.startsWith("https://code.claude.com/docs/en/"))).toBe(true);
  });

  test("bypass default mode in a project file is reported as ignored", () => {
    const settings = { permissions: { defaultMode: "bypassPermissions" } };
    expect(codes(claudeSettingsFindings(settings, json(settings), { scope: "project", homeDir: HOME }))).toEqual([["info", "bypass-default-mode-ignored"]]);
  });

  test("lists each hook command with secrets and the home path redacted", () => {
    const settings = { hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: `${HOME}/bin/notify --token ${TOKEN}` }] }] } };
    const findings = claudeSettingsFindings(settings, json(settings), { scope: "user", homeDir: HOME });
    expect(codes(findings)).toEqual([["info", "hook-command"]]);
    expect(findings[0]!.message).toContain("Stop");
    expect(findings[0]!.message).toContain("~/bin/notify");
    expect(findings[0]!.message).not.toContain(TOKEN);
  });

  test("ignores a settings value that is not an object", () => {
    expect(claudeSettingsFindings(["not", "settings"], "[]", { scope: "user", homeDir: HOME })).toEqual([]);
  });

  test("redacts secrets placed in hook event, matcher and type names", () => {
    const settings = { hooks: { [`Stop-${TOKEN}`]: [{ matcher: TOKEN, hooks: [{ type: TOKEN }] }] } };
    const findings = claudeSettingsFindings(settings, json(settings), { scope: "user", homeDir: HOME });
    expect(findings).toHaveLength(1);
    expect(JSON.stringify(findings)).not.toContain(TOKEN);
  });

  test("redacts a secret inside an inert allow glob", () => {
    const settings = { permissions: { allow: [`*${TOKEN}`] } };
    const findings = claudeSettingsFindings(settings, json(settings), { scope: "user", homeDir: HOME });
    expect(codes(findings)).toEqual([["info", "inert-allow-glob"]]);
    expect(JSON.stringify(findings)).not.toContain(TOKEN);
  });

  test("tolerates wrong types without findings or throws", () => {
    const settings = { permissions: { allow: "Bash" }, hooks: "notarray" };
    expect(claudeSettingsFindings(settings, json(settings), { scope: "user", homeDir: HOME })).toEqual([]);
    expect(codexConfigFindings({ notify: 5, mcp_servers: "x" }, "", { homeDir: HOME })).toEqual([]);
  });
});

describe("claudeMcpFindings", () => {
  const config = {
    mcpServers: {
      local: { command: `${HOME}/bin/server`, args: ["--port", "1"], env: { GITHUB_TOKEN: TOKEN, MODE: "dev", REF: "${API_KEY}" } },
      remote: { type: "http", url: `https://user:pass12345@mcp.example.com/mcp`, headers: { Authorization: `Bearer ${TOKEN}` } },
    },
    projects: {
      "/work/app": { mcpServers: { scoped: { command: "npx", args: ["scoped-server"] } } },
      "/work/other": { mcpServers: { unrelated: { command: "npx" } } },
    },
  };

  test("lists servers for the file and the current project, naming env and header keys only", () => {
    const findings = claudeMcpFindings(config, json(config), { homeDir: HOME, projectKeys: ["/work/app"], scanValues: true });
    const out = JSON.stringify(findings);
    expect(findings.filter((item) => item.code === "mcp-server").map((item) => item.message.split('"')[1])).toEqual(["local", "remote", "scoped"]);
    expect(out).toContain("GITHUB_TOKEN");
    expect(out).toContain("Authorization");
    expect(out).toContain("~/bin/server --port 1");
    expect(out).not.toContain("unrelated");
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain("pass12345");
  });

  test("with value scanning, reports literal secrets in env and headers but not references", () => {
    const findings = claudeMcpFindings(config, json(config), { homeDir: HOME, projectKeys: ["/work/app"], scanValues: true });
    expect(findings.filter((item) => item.code === "mcp-literal-secret").map((item) => item.message)).toEqual([
      'MCP server "local" env GITHUB_TOKEN holds a literal secret',
      'MCP server "remote" header Authorization holds a literal secret',
    ]);
  });

  test("redacts secrets placed in server names and env or header key names", () => {
    const named = { mcpServers: { [`srv-${TOKEN}`]: { command: "c", env: { [`K-${TOKEN}`]: TOKEN } } } };
    const findings = claudeMcpFindings(named, json(named), { homeDir: HOME, projectKeys: ["/work/app"], scanValues: true });
    expect(findings.map((item) => item.code)).toEqual(["mcp-server", "mcp-literal-secret"]);
    expect(JSON.stringify(findings)).not.toContain(TOKEN);
  });

  test("finds project servers keyed by the project root when run from a subdirectory", () => {
    const findings = claudeMcpFindings(config, json(config), { homeDir: HOME, projectKeys: ["/work/app", "/work/app/src"], scanValues: false });
    expect(findings.map((item) => item.message.split('"')[1])).toEqual(["local", "remote", "scoped"]);
  });

  test("without value scanning, leaves secrets to the raw text scan", () => {
    const findings = claudeMcpFindings(config, json(config), { homeDir: HOME, projectKeys: ["/work/app"], scanValues: false });
    expect(findings.some((item) => item.code === "mcp-literal-secret")).toBe(false);
  });
});

describe("codexConfigFindings", () => {
  test("reports the full-access preset once when approvals are off and the sandbox is disabled", () => {
    const text = `approval_policy = "never"\nsandbox_mode = "danger-full-access"\n`;
    const findings = codexConfigFindings({ approval_policy: "never", sandbox_mode: "danger-full-access" }, text, { homeDir: HOME });
    expect(codes(findings)).toEqual([["high", "full-access"]]);
    expect(findings[0]!.line).toBe(1);
  });

  test("reports a disabled sandbox through default_permissions and approvals off separately", () => {
    expect(codes(codexConfigFindings({ default_permissions: ":danger-full-access" }, "", { homeDir: HOME }))).toEqual([["high", "no-sandbox"]]);
    expect(codes(codexConfigFindings({ approval_policy: "never", sandbox_mode: "workspace-write" }, "", { homeDir: HOME }))).toEqual([["warning", "approval-never"]]);
  });

  test("lists notify, MCP servers and shell environment keys without values", () => {
    const config = {
      notify: [`${HOME}/bin/notify`, "--done"],
      mcp_servers: { engram: { command: "engram", args: ["mcp"], env: { ENGRAM_TOKEN: TOKEN } }, docs: { url: "https://docs.example.com/mcp" }, off: { command: "x", enabled: false } },
      shell_environment_policy: { set: { DEPLOY_TOKEN: TOKEN, MODE: "dev" } },
    };
    const findings = codexConfigFindings(config, `[mcp_servers.engram]\ncommand = "engram"\n`, { homeDir: HOME });
    expect(codes(findings)).toEqual([["info", "notify-command"], ["info", "mcp-server"], ["info", "mcp-server"], ["info", "shell-env-set"]]);
    expect(findings[1]!.line).toBe(1);
    const out = JSON.stringify(findings);
    expect(out).toContain("~/bin/notify --done");
    expect(out).toContain("ENGRAM_TOKEN");
    expect(out).toContain("DEPLOY_TOKEN, MODE");
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain('"off"');
  });
});

describe("opencodeConfigFindings", () => {
  test("a top-level allow string allows everything", () => {
    expect(codes(opencodeConfigFindings({ permission: "allow" }, "", { homeDir: HOME }))).toEqual([["high", "allow-everything"]]);
  });

  test("shell runs without asking when bash is unset, allow, or allow for every pattern", () => {
    for (const permission of [undefined, { bash: "allow" }, { bash: { "*": "allow", "git push *": "deny" } }]) {
      expect(codes(opencodeConfigFindings({ permission }, "", { homeDir: HOME }))).toEqual([["warning", "shell-without-prompt"]]);
    }
    expect(opencodeConfigFindings({ permission: { bash: { "*": "ask", "git status *": "allow" } } }, "", { homeDir: HOME })).toEqual([]);
    expect(opencodeConfigFindings({ permission: 5 }, "", { homeDir: HOME })).toEqual([]);
  });

  test("lists local and remote MCP servers from the v1 and v2 shapes", () => {
    const v1 = { permission: { bash: "ask" }, mcp: { pw: { type: "local", command: ["npx", "-y", "pw"], environment: { PW_TOKEN: TOKEN } }, old: { enabled: false } } };
    const v2 = { permission: { bash: "ask" }, mcp: { servers: { ctx: { type: "remote", url: "https://mcp.example.com/mcp", headers: { KEY: "{env:KEY}" } } } } };
    const first = opencodeConfigFindings(v1, "", { homeDir: HOME });
    expect(codes(first)).toEqual([["info", "mcp-server"]]);
    expect(first[0]!.message).toContain("npx -y pw");
    expect(first[0]!.message).toContain("PW_TOKEN");
    expect(JSON.stringify(first)).not.toContain(TOKEN);
    expect(opencodeConfigFindings(v2, "", { homeDir: HOME }).map((item) => item.message)).toEqual([
      'MCP server "ctx" connects to https://mcp.example.com/mcp (headers: KEY)',
    ]);
  });
});
