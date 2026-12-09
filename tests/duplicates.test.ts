import { describe, expect, test } from "bun:test";
import { duplicateCounts, findDuplicates, sectionUnits, triggerPhrases, type McpSource, type SectionSource, type SkillSource } from "../src/domain/duplicates";

const HOME = "/home/dev";
const LEAK = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const BODY = "Run the focused test first, then the whole suite, and report every failure with its output.\n";
const SECTION = `## Verification\n\n${BODY}`;

function file(agent: SectionSource["agent"], path: string, text: string, extra: Partial<SectionSource> = {}): SectionSource {
  return { agent, path, identity: path, bytes: new TextEncoder().encode(text), ...extra };
}

function skill(agent: SkillSource["agent"], path: string, name: string, description: string): SkillSource {
  return { agent, path, identity: path, text: `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\nbody\n` };
}

function server(agent: McpSource["agent"], path: string, name: string, target: string, extra: Partial<McpSource> = {}): McpSource {
  return { agent, path, identity: path, scope: "user", name, target, ...extra };
}

const none = { sections: [], skills: [], mcpServers: [] };

describe("sectionUnits", () => {
  test("splits the text before the first H2 and each H2 section, with lines", () => {
    const units = sectionUnits(new TextEncoder().encode(`# Title\n\nintro\n\n${SECTION}`));
    expect(units.map((unit) => [unit.heading, unit.startLine, unit.endLine])).toEqual([[undefined, 1, 4], ["Verification", 5, 7]]);
  });

  test("ignores blank lines, indentation and marker comments when comparing", () => {
    const plain = sectionUnits(new TextEncoder().encode(SECTION))[0];
    const marked = sectionUnits(new TextEncoder().encode(`## Verification\n<!-- gentle-ai:rules -->\n\n   ${BODY}\n<!-- /gentle-ai:rules -->\n`))[0];
    expect(marked.key).toBe(plain.key);
  });

  test("drops sections that are not fully inside the loaded bytes", () => {
    const text = `${SECTION}${SECTION.replace("Verification", "Second")}`;
    expect(sectionUnits(new TextEncoder().encode(text), SECTION.length + 5).map((unit) => unit.heading)).toEqual(["Verification"]);
  });

  test("a heading that is not UTF-8 makes the file yield no units instead of throwing", () => {
    const bytes = new Uint8Array([...new TextEncoder().encode("## "), 0xff, 0x0a, ...new TextEncoder().encode(BODY)]);
    expect(sectionUnits(bytes)).toEqual([]);
  });
});

describe("repeated sections", () => {
  test("the same section in two files of one agent is paid twice", () => {
    const groups = findDuplicates({ ...none, sections: [file("claude-code", "/a/CLAUDE.md", SECTION), file("claude-code", "/b/CLAUDE.md", `intro\n${SECTION}`)] }, { homeDir: HOME });
    expect(groups).toEqual([{
      kind: "section", scope: "same-agent", agents: ["claude-code"], heading: "Verification",
      bytes: SECTION.length, repeatedBytes: SECTION.length, repeatedTokens: Math.ceil(SECTION.length / 3.5),
      occurrences: [
        { agent: "claude-code", path: "/a/CLAUDE.md", startLine: 1, endLine: 3 },
        { agent: "claude-code", path: "/b/CLAUDE.md", startLine: 2, endLine: 4 },
      ],
    }]);
  });

  test("a section repeated inside one file counts too", () => {
    const groups = findDuplicates({ ...none, sections: [file("codex", "/a/AGENTS.md", `${SECTION}${SECTION}`)] }, { homeDir: HOME });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ scope: "same-agent", repeatedBytes: SECTION.length });
  });

  test("the same physical file read by two agents is not a duplicate", () => {
    const groups = findDuplicates({ ...none, sections: [file("codex", "/p/AGENTS.md", SECTION), file("opencode", "/p/AGENTS.md", SECTION)] }, { homeDir: HOME });
    expect(groups).toEqual([]);
  });

  test("a symlink and its target are one file", () => {
    const groups = findDuplicates({ ...none, sections: [file("claude-code", "/a/CLAUDE.md", SECTION, { identity: "/real.md" }), file("claude-code", "/b/CLAUDE.md", SECTION, { identity: "/real.md" })] }, { homeDir: HOME });
    expect(groups).toEqual([]);
  });

  test("one file reached twice by an agent counts once in occurrences and repeated bytes", () => {
    const groups = findDuplicates({ ...none, sections: [
      file("claude-code", "/a.md", SECTION, { identity: "/real.md" }),
      file("claude-code", "/b.md", SECTION, { identity: "/real.md" }),
      file("claude-code", "/c.md", SECTION),
    ] }, { homeDir: HOME });
    expect(groups).toEqual([expect.objectContaining({ repeatedBytes: SECTION.length })]);
    expect(groups[0].occurrences.map((item) => item.path)).toEqual(["/a.md", "/c.md"]);
  });

  test("copies in different files of different agents are reported across agents, without a token charge", () => {
    const groups = findDuplicates({ ...none, sections: [file("claude-code", "/h/.claude/CLAUDE.md", SECTION), file("codex", "/h/.codex/AGENTS.md", SECTION)] }, { homeDir: HOME });
    expect(groups).toEqual([expect.objectContaining({ kind: "section", scope: "across-agents", agents: ["claude-code", "codex"] })]);
    expect(groups[0]).not.toHaveProperty("repeatedBytes");
  });

  test("short sections are ignored", () => {
    const tiny = "## Notes\n\nTBD\n";
    expect(findDuplicates({ ...none, sections: [file("codex", "/a.md", tiny), file("codex", "/b.md", tiny)] }, { homeDir: HOME })).toEqual([]);
  });

  test("a section cut away by a cap is not loaded, so it is not a duplicate", () => {
    const groups = findDuplicates({ ...none, sections: [file("codex", "/a.md", SECTION), file("codex", "/b.md", `${"x".repeat(50)}\n${SECTION}`, { loadedBytes: 60 })] }, { homeDir: HOME });
    expect(groups).toEqual([]);
  });

  test("each occurrence names the owner of the block it starts in", () => {
    const blocks = [{ owner: "gentle-ai" as const, startByte: 0, bytes: SECTION.length, startLine: 1, endLine: 3 }];
    const groups = findDuplicates({ ...none, sections: [file("codex", "/a.md", SECTION, { blocks }), file("codex", "/b.md", SECTION)] }, { homeDir: HOME });
    expect(groups[0].occurrences).toEqual([expect.objectContaining({ path: "/a.md", owner: "gentle-ai" }), expect.not.objectContaining({ owner: expect.anything() })]);
  });

  test("a heading carrying a secret is redacted", () => {
    const text = `## Rotate ${LEAK} monthly\n\n${BODY}`;
    const groups = findDuplicates({ ...none, sections: [file("codex", "/a.md", text), file("codex", `${HOME}/b.md`, text)] }, { homeDir: HOME });
    expect(JSON.stringify(groups)).not.toContain(LEAK.slice(4));
    expect(groups[0].occurrences[1].path).toBe(`${HOME}/b.md`);
  });
});

describe("MCP servers", () => {
  test("the same name defined twice in one agent is reported with both origins", () => {
    const groups = findDuplicates({ ...none, mcpServers: [server("claude-code", "/h/.claude.json", "engram", "engram mcp", { line: 3 }), server("claude-code", "/p/.mcp.json", "engram", "engram mcp", { scope: "project", line: 2 })] }, { homeDir: HOME });
    expect(groups).toEqual([{
      kind: "mcp-server", scope: "same-agent", rule: "same-name", agents: ["claude-code"], names: ["engram"],
      occurrences: [
        { agent: "claude-code", path: "/h/.claude.json", scope: "user", name: "engram", line: 3 },
        { agent: "claude-code", path: "/p/.mcp.json", scope: "project", name: "engram", line: 2 },
      ],
    }]);
  });

  test("two names that run the same command are the same server loaded twice", () => {
    const groups = findDuplicates({ ...none, mcpServers: [server("codex", "/c.toml", "mem", `engram mcp --token ${LEAK}`), server("codex", "/c.toml", "engram", `engram mcp --token ${LEAK}`)] }, { homeDir: HOME });
    expect(groups).toEqual([expect.objectContaining({ kind: "mcp-server", scope: "same-agent", rule: "same-target", names: ["mem", "engram"] })]);
    expect(JSON.stringify(groups)).not.toContain(LEAK.slice(4));
    expect(JSON.stringify(groups)).not.toContain("--token");
  });

  test("one server name configured in several agents is reported across agents by name only", () => {
    const groups = findDuplicates({ ...none, mcpServers: [server("claude-code", "/h/.claude.json", "engram", "engram mcp"), server("codex", "/h/.codex/config.toml", "engram", "other")] }, { homeDir: HOME });
    expect(groups).toEqual([expect.objectContaining({ kind: "mcp-server", scope: "across-agents", rule: "same-name", agents: ["claude-code", "codex"] })]);
  });

  test("a server name carrying a secret is redacted", () => {
    const name = `srv-${LEAK}`;
    const groups = findDuplicates({ ...none, mcpServers: [server("codex", "/a.toml", name, "x"), server("codex", "/b.toml", name, "y")] }, { homeDir: HOME });
    expect(JSON.stringify(groups)).not.toContain(LEAK.slice(4));
  });
});

describe("skills", () => {
  test("the same skill name from two folders of one agent", () => {
    const groups = findDuplicates({ ...none, skills: [skill("opencode", "/h/.claude/skills/a/SKILL.md", "review", "Reviews."), skill("opencode", "/h/.agents/skills/a/SKILL.md", "review", "Other.")] }, { homeDir: HOME });
    expect(groups).toEqual([{
      kind: "skill", scope: "same-agent", rule: "same-name", agents: ["opencode"], names: ["review"],
      occurrences: [
        { agent: "opencode", path: "/h/.claude/skills/a/SKILL.md", name: "review" },
        { agent: "opencode", path: "/h/.agents/skills/a/SKILL.md", name: "review" },
      ],
    }]);
  });

  test("a skill without a frontmatter name is named by its folder", () => {
    const nameless = { agent: "claude-code" as const, path: "/s/demo/SKILL.md", identity: "/s/demo/SKILL.md", text: "---\ndescription: x\n---\n" };
    const groups = findDuplicates({ ...none, skills: [nameless, skill("claude-code", "/t/demo/SKILL.md", "demo", "y")] }, { homeDir: HOME });
    expect(groups).toEqual([expect.objectContaining({ rule: "same-name", names: ["demo"] })]);
  });

  test("identical descriptions under different names", () => {
    const groups = findDuplicates({ ...none, skills: [skill("claude-code", "/a/SKILL.md", "a", "Writes  commit messages."), skill("claude-code", "/b/SKILL.md", "b", "writes commit messages.")] }, { homeDir: HOME });
    expect(groups).toEqual([expect.objectContaining({ kind: "skill", rule: "same-description", names: ["a", "b"] })]);
  });

  test("skills sharing an explicit trigger phrase", () => {
    const groups = findDuplicates({ ...none, skills: [
      skill("claude-code", "/a/SKILL.md", "branch-pr", "Trigger: creating PRs, opening PRs for review. Does more."),
      skill("claude-code", "/b/SKILL.md", "chained-pr", "Trigger: stacked PRs, Opening PRs for review."),
      skill("claude-code", "/c/SKILL.md", "other", "Trigger: creating issues."),
    ] }, { homeDir: HOME });
    expect(groups).toEqual([expect.objectContaining({ kind: "skill", scope: "same-agent", rule: "shared-trigger", names: ["branch-pr", "chained-pr"], triggers: ["opening PRs for review"] })]);
  });

  test("agents reading the same skill files get one shared-trigger group each", () => {
    const shared = [["/h/.claude/skills/a/SKILL.md", "a"], ["/h/.claude/skills/b/SKILL.md", "b"]] as const;
    const groups = findDuplicates({ ...none, skills: (["claude-code", "opencode"] as const).flatMap((agent) => shared.map(([path, name]) => skill(agent, path, name, "Trigger: reviewing pull requests."))) }, { homeDir: HOME });
    const triggers = groups.filter((group) => group.kind === "skill" && group.rule === "shared-trigger");
    expect(triggers.map((group) => [group.agents, group.kind === "skill" ? group.triggers : undefined])).toEqual([[["claude-code"], ["reviewing pull requests"]], [["opencode"], ["reviewing pull requests"]]]);
  });

  test("a trigger phrase carrying a secret is redacted, never normalized into a readable form", () => {
    const groups = findDuplicates({ ...none, skills: [
      skill("codex", "/a/SKILL.md", "a", `Trigger: rotate ${LEAK} keys.`),
      skill("codex", "/b/SKILL.md", "b", `Trigger: rotate ${LEAK} keys.`),
    ] }, { homeDir: HOME });
    expect(JSON.stringify(groups)).not.toContain(LEAK.slice(4));
  });

  test("the same skill file shared by two agents is not a duplicate; copies are across agents", () => {
    const shared = findDuplicates({ ...none, skills: [skill("claude-code", "/h/.claude/skills/a/SKILL.md", "a", "x"), skill("opencode", "/h/.claude/skills/a/SKILL.md", "a", "x")] }, { homeDir: HOME });
    expect(shared).toEqual([]);
    const copies = findDuplicates({ ...none, skills: [skill("claude-code", "/h/.claude/skills/a/SKILL.md", "a", "x"), skill("codex", "/h/.agents/skills/a/SKILL.md", "a", "x")] }, { homeDir: HOME });
    expect(copies).toEqual([expect.objectContaining({ scope: "across-agents", rule: "same-name", agents: ["claude-code", "codex"] })]);
  });
});

describe("triggerPhrases", () => {
  test("reads the explicit trigger clause and keeps phrases of two or more words", () => {
    expect(triggerPhrases("Create PRs. Trigger: creating, opening, or preparing PRs for review. Not for issues.")).toEqual(["preparing PRs for review"]);
    expect(triggerPhrases("Triggers on: judgment day, dual review; juzgar")).toEqual(["judgment day", "dual review"]);
    expect(triggerPhrases("No clause here, only prose.")).toEqual([]);
  });
});

describe("secrets glued to an identifier", () => {
  test("are redacted in headings, server names, skill names and trigger phrases", () => {
    const glued = `x_${LEAK}`;
    const heading = `## deploy_${LEAK}\n\n${BODY}`;
    const groups = findDuplicates({
      sections: [file("codex", "/a.md", heading), file("codex", "/b.md", heading)],
      mcpServers: [server("codex", "/a.toml", `srv_${LEAK}`, "u"), server("codex", "/b.toml", `srv_${LEAK}`, "v")],
      skills: [skill("codex", "/a/SKILL.md", glued, `Trigger: rotate x_${LEAK} keys.`), skill("codex", "/b/SKILL.md", glued, `Trigger: rotate x_${LEAK} keys.`)],
    }, { homeDir: HOME });
    expect(groups.map((group) => `${group.kind}/${"rule" in group ? group.rule : "-"}`).sort()).toEqual(["mcp-server/same-name", "section/-", "skill/same-name"]);
    expect(JSON.stringify(groups)).not.toContain(LEAK.slice(4));
  });
});

describe("duplicateCounts", () => {
  test("counts same-agent groups by kind and the repeated cost for one agent", () => {
    const groups = findDuplicates({
      sections: [file("claude-code", "/a.md", SECTION), file("claude-code", "/b.md", SECTION), file("codex", "/c.md", SECTION)],
      skills: [],
      mcpServers: [server("claude-code", "/x.json", "e", "t"), server("claude-code", "/y.json", "e", "t")],
    }, { homeDir: HOME });
    expect(duplicateCounts(groups, "claude-code")).toEqual({ sections: 1, mcpServers: 1, skills: 0, acrossAgents: 1, repeatedBytes: SECTION.length, repeatedTokens: Math.ceil(SECTION.length / 3.5) });
    expect(duplicateCounts(groups, "codex")).toEqual({ sections: 0, mcpServers: 0, skills: 0, acrossAgents: 1, repeatedBytes: 0, repeatedTokens: 0 });
  });
});
