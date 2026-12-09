import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { extractImports, resolveLoadMap, type LoadContext, type LoadMapEntry, type LoadMapFs } from "../src/domain/load-rules";
import { CLAUDE_CODE_LOAD_SPEC } from "../src/domain/load-rules/claude-code";
import { CODEX_LOAD_SPEC } from "../src/domain/load-rules/codex";
import { OPENCODE_LOAD_SPEC } from "../src/domain/load-rules/opencode";

function memFs(files: Record<string, string>, dirs: string[] = []): LoadMapFs {
  const dirSet = new Set<string>(["/"]);
  const addParents = (path: string) => {
    for (let dir = dirname(path); !dirSet.has(dir); dir = dirname(dir)) dirSet.add(dir);
  };
  for (const path of Object.keys(files)) addParents(path);
  for (const dir of dirs) { dirSet.add(dir); addParents(dir); }
  return {
    stat(path) {
      if (path in files) return { kind: "file", size: Buffer.byteLength(files[path]), realPath: path };
      if (dirSet.has(path)) return { kind: "dir", size: 0, realPath: path };
      return null;
    },
    listDir(path) {
      const prefix = path === "/" ? "/" : `${path}/`;
      const names = new Set<string>();
      for (const candidate of [...Object.keys(files), ...dirSet]) {
        if (candidate !== path && candidate.startsWith(prefix)) names.add(candidate.slice(prefix.length).split("/")[0]);
      }
      return [...names].sort();
    },
    readText(path) {
      return path in files ? files[path] : null;
    },
  };
}

const HOME = "/u/me";
const PROJECT = "/u/me/work/proj";
const CWD = `${PROJECT}/pkg`;

function ctx(overrides: Partial<LoadContext> = {}): LoadContext {
  return { home: HOME, cwd: CWD, env: {}, platform: "darwin", ...overrides };
}

function entriesFor(entries: LoadMapEntry[], kind: string) {
  return entries.filter((entry) => entry.artifactKind === kind);
}

function loadedPaths(entries: LoadMapEntry[], kind = "instructions") {
  return entriesFor(entries, kind).filter((entry) => entry.status === "loaded").map((entry) => entry.path);
}

describe("Claude Code load rules", () => {
  test("concatenates ancestor instructions root to cwd with CLAUDE.local.md after CLAUDE.md", () => {
    const fs = memFs({
      [`${HOME}/.claude/CLAUDE.md`]: "user",
      "/u/CLAUDE.md": "far ancestor",
      [`${PROJECT}/CLAUDE.local.md`]: "local",
      [`${PROJECT}/CLAUDE.md`]: "project",
      [`${PROJECT}/.git/HEAD`]: "ref",
      [`${CWD}/.claude/CLAUDE.md`]: "pkg",
    });
    const { entries } = resolveLoadMap([CLAUDE_CODE_LOAD_SPEC], fs, ctx());
    expect(loadedPaths(entries)).toEqual([
      `${HOME}/.claude/CLAUDE.md`,
      "/u/CLAUDE.md",
      `${PROJECT}/CLAUDE.md`,
      `${PROJECT}/CLAUDE.local.md`,
      `${CWD}/.claude/CLAUDE.md`,
    ]);
    const orders = entries.map((entry) => entry.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
  });

  test("skips AGENTS.md when a CLAUDE.md exists in cwd or above, loads it otherwise", () => {
    const withClaude = resolveLoadMap([CLAUDE_CODE_LOAD_SPEC], memFs({
      [`${PROJECT}/CLAUDE.md`]: "project",
      [`${CWD}/AGENTS.md`]: "agents",
    }), ctx()).entries;
    const skipped = withClaude.find((entry) => entry.path === `${CWD}/AGENTS.md`);
    expect(skipped?.status).toBe("skipped");
    expect(skipped?.reason).toBe("AGENTS.md ignored: CLAUDE.md present");

    const withoutClaude = resolveLoadMap([CLAUDE_CODE_LOAD_SPEC], memFs({
      [`${HOME}/.claude/CLAUDE.md`]: "user only",
      [`${CWD}/AGENTS.md`]: "agents",
    }), ctx()).entries;
    expect(withoutClaude.find((entry) => entry.path === `${CWD}/AGENTS.md`)?.status).toBe("loaded");
  });

  test("rules without paths frontmatter are eager, with paths are lazy", () => {
    const fs = memFs({
      [`${PROJECT}/.git/HEAD`]: "ref",
      [`${PROJECT}/.claude/rules/style.md`]: "Always be concise.",
      [`${PROJECT}/.claude/rules/api/routes.md`]: "---\npaths:\n  - src/api/**\n---\nUse zod.",
    });
    const rules = entriesFor(resolveLoadMap([CLAUDE_CODE_LOAD_SPEC], fs, ctx()).entries, "rule");
    const eager = rules.find((entry) => entry.path.endsWith("style.md"));
    const lazy = rules.find((entry) => entry.path.endsWith("routes.md"));
    expect(eager).toMatchObject({ status: "loaded", loadTiming: "eager", scope: "project" });
    expect(lazy).toMatchObject({ status: "lazy", loadTiming: "lazy_on_file_access" });
  });

  test("follows @imports up to depth 4 and ignores code spans and fences", () => {
    const fs = memFs({
      [`${CWD}/CLAUDE.md`]: "See @docs/a.md\n```\n@docs/fenced.md\n```\nInline `@docs/span.md` too.\nMail me@example.com",
      [`${CWD}/docs/a.md`]: "@b.md",
      [`${CWD}/docs/b.md`]: "@c.md",
      [`${CWD}/docs/c.md`]: "@d.md",
      [`${CWD}/docs/d.md`]: "@e.md",
      [`${CWD}/docs/e.md`]: "too deep",
      [`${CWD}/docs/fenced.md`]: "never",
      [`${CWD}/docs/span.md`]: "never",
    });
    const { entries } = resolveLoadMap([CLAUDE_CODE_LOAD_SPEC], fs, ctx());
    const instructions = entriesFor(entries, "instructions").filter((entry) => entry.present);
    expect(instructions.map((entry) => [entry.path.replace(`${CWD}/`, ""), entry.status])).toEqual([
      ["CLAUDE.md", "loaded"],
      ["docs/a.md", "loaded"],
      ["docs/b.md", "loaded"],
      ["docs/c.md", "loaded"],
      ["docs/d.md", "loaded"],
      ["docs/e.md", "skipped"],
    ]);
    expect(instructions[1].reason).toContain(`imported by ${CWD}/CLAUDE.md`);
    expect(instructions[5].reason).toContain("depth limit 4");
    expect(entries.some((entry) => entry.path.endsWith("fenced.md") || entry.path.endsWith("span.md"))).toBe(false);
  });

  test("extractImports ignores fences, spans and emails", () => {
    expect(extractImports("@a.md and @~/b.md.\n~~~\n@c.md\n~~~\n`@d.md` x@y.z")).toEqual(["a.md", "~/b.md"]);
  });

  test("CLAUDE_CONFIG_DIR relocates the user home and .claude.json", () => {
    const fs = memFs({
      "/cfg/claude/CLAUDE.md": "relocated",
      "/cfg/claude/.claude.json": "{}",
      [`${HOME}/.claude/CLAUDE.md`]: "ignored",
    });
    const { entries, agents } = resolveLoadMap([CLAUDE_CODE_LOAD_SPEC], fs, ctx({ env: { CLAUDE_CONFIG_DIR: "/cfg/claude" } }));
    expect(agents[0].configHome).toBe("/cfg/claude");
    const user = entriesFor(entries, "instructions").filter((entry) => entry.scope === "user" && entry.status === "loaded");
    expect(user.map((entry) => entry.path)).toEqual(["/cfg/claude/CLAUDE.md"]);
    expect(entries.find((entry) => entry.path === `${HOME}/.claude/CLAUDE.md`)?.scope).toBe("project");
    expect(entriesFor(entries, "mcp").find((entry) => entry.path === "/cfg/claude/.claude.json")?.present).toBe(true);
  });

  test("reports managed paths for the platform and a lazy subtree entry", () => {
    const { entries } = resolveLoadMap([CLAUDE_CODE_LOAD_SPEC], memFs({}), ctx({ platform: "linux" }));
    const managed = entries.filter((entry) => entry.scope === "managed");
    expect(managed.map((entry) => entry.path)).toContain("/etc/claude-code/CLAUDE.md");
    expect(managed.every((entry) => entry.status === "not_present")).toBe(true);
    expect(managed.some((entry) => entry.path.startsWith("/Library"))).toBe(false);
    expect(entries.some((entry) => entry.scope === "directory" && entry.status === "lazy")).toBe(true);
  });

  test("lists skills and subagents as metadata eager, body lazy", () => {
    const fs = memFs({
      [`${HOME}/.claude/skills/deploy/SKILL.md`]: "---\nname: deploy\n---\n",
      [`${HOME}/.claude/agents/reviewer.md`]: "---\nname: reviewer\n---\n",
    });
    const { entries } = resolveLoadMap([CLAUDE_CODE_LOAD_SPEC], fs, ctx());
    expect(entriesFor(entries, "skill").find((entry) => entry.present)).toMatchObject({
      path: `${HOME}/.claude/skills/deploy/SKILL.md`, loadTiming: "metadata_eager_body_lazy", status: "loaded",
    });
    expect(entriesFor(entries, "subagent").find((entry) => entry.present)?.path).toBe(`${HOME}/.claude/agents/reviewer.md`);
  });
});

describe("Codex load rules", () => {
  test("reads one file per directory from the git root down to cwd", () => {
    const fs = memFs({
      "/u/me/work/AGENTS.md": "outside root",
      [`${PROJECT}/.git/HEAD`]: "ref",
      [`${PROJECT}/AGENTS.override.md`]: "override",
      [`${PROJECT}/AGENTS.md`]: "normal",
      [`${CWD}/AGENTS.override.md`]: "",
      [`${CWD}/AGENTS.md`]: "pkg",
    });
    const { entries } = resolveLoadMap([CODEX_LOAD_SPEC], fs, ctx());
    expect(loadedPaths(entries)).toEqual([`${PROJECT}/AGENTS.override.md`, `${CWD}/AGENTS.md`]);
    expect(entries.find((entry) => entry.path === `${PROJECT}/AGENTS.md`)?.reason)
      .toBe("Codex reads one file per directory: AGENTS.override.md wins");
    expect(entries.find((entry) => entry.path === `${CWD}/AGENTS.override.md`)?.reason).toBe("empty file");
    expect(entries.some((entry) => entry.path === "/u/me/work/AGENTS.md")).toBe(false);
  });

  test("checks only cwd when no .git root exists", () => {
    const fs = memFs({ [`${PROJECT}/AGENTS.md`]: "parent", [`${CWD}/AGENTS.md`]: "cwd" });
    expect(loadedPaths(resolveLoadMap([CODEX_LOAD_SPEC], fs, ctx()).entries)).toEqual([`${CWD}/AGENTS.md`]);
  });

  test("marks files past the combined 32 KiB cap as truncated, then skipped", () => {
    const fs = memFs({
      [`${HOME}/.codex/AGENTS.md`]: "g".repeat(20 * 1024),
      [`${PROJECT}/.git/HEAD`]: "ref",
      [`${PROJECT}/AGENTS.md`]: "p".repeat(20 * 1024),
      [`${CWD}/AGENTS.md`]: "c".repeat(10),
    });
    const instructions = entriesFor(resolveLoadMap([CODEX_LOAD_SPEC], fs, ctx()).entries, "instructions").filter((entry) => entry.present);
    expect(instructions.map((entry) => entry.status)).toEqual(["loaded", "truncated", "skipped"]);
    expect(instructions[1].reason).toContain("exceeds combined 32 KiB cap");
    expect(instructions[2].reason).toContain("exceeds combined 32 KiB cap");
    expect(instructions.map((entry) => entry.loadedBytes)).toEqual([undefined, 12 * 1024, undefined]);
  });

  test("CODEX_HOME relocates the global instructions and config", () => {
    const fs = memFs({ "/opt/codex/AGENTS.md": "relocated", "/opt/codex/config.toml": "", [`${HOME}/.codex/AGENTS.md`]: "ignored" });
    const { entries, agents } = resolveLoadMap([CODEX_LOAD_SPEC], fs, ctx({ env: { CODEX_HOME: "/opt/codex" } }));
    expect(agents[0].configHome).toBe("/opt/codex");
    expect(loadedPaths(entries)).toEqual(["/opt/codex/AGENTS.md"]);
    expect(entriesFor(entries, "settings").find((entry) => entry.path === "/opt/codex/config.toml")?.status).toBe("loaded");
  });

  test("lists repo skills from cwd up to the repo root", () => {
    const fs = memFs({
      [`${PROJECT}/.git/HEAD`]: "ref",
      [`${PROJECT}/.agents/skills/lint/SKILL.md`]: "x",
      [`${HOME}/.agents/skills/notes/SKILL.md`]: "y",
    });
    const skills = entriesFor(resolveLoadMap([CODEX_LOAD_SPEC], fs, ctx()).entries, "skill").filter((entry) => entry.present);
    expect(skills.map((entry) => [entry.scope, entry.path])).toEqual([
      ["user", `${HOME}/.agents/skills/notes/SKILL.md`],
      ["project", `${PROJECT}/.agents/skills/lint/SKILL.md`],
    ]);
  });
});

describe("OpenCode load rules", () => {
  test("walks AGENTS.md up toward home with a per-directory CLAUDE.md fallback", () => {
    const fs = memFs({
      [`${HOME}/.config/opencode/AGENTS.md`]: "global",
      [`${HOME}/work/AGENTS.md`]: "work",
      [`${PROJECT}/CLAUDE.md`]: "fallback",
      [`${CWD}/AGENTS.md`]: "pkg",
      [`${CWD}/CLAUDE.md`]: "shadowed",
      [`${HOME}/AGENTS.md`]: "home is not walked",
    });
    const { entries } = resolveLoadMap([OPENCODE_LOAD_SPEC], fs, ctx());
    expect(loadedPaths(entries)).toEqual([
      `${HOME}/.config/opencode/AGENTS.md`,
      `${CWD}/AGENTS.md`,
      `${PROJECT}/CLAUDE.md`,
      `${HOME}/work/AGENTS.md`,
    ]);
    expect(entries.find((entry) => entry.path === `${CWD}/CLAUDE.md`)?.reason)
      .toBe("OpenCode reads one file per directory: AGENTS.md wins");
  });

  test("uses ~/.claude/CLAUDE.md only when the global AGENTS.md is absent", () => {
    const both = resolveLoadMap([OPENCODE_LOAD_SPEC], memFs({
      [`${HOME}/.config/opencode/AGENTS.md`]: "global",
      [`${HOME}/.claude/CLAUDE.md`]: "claude",
    }), ctx()).entries;
    expect(both.find((entry) => entry.path === `${HOME}/.claude/CLAUDE.md`)).toMatchObject({
      status: "skipped", reason: "CLAUDE.md ignored: AGENTS.md present",
    });
    const fallback = resolveLoadMap([OPENCODE_LOAD_SPEC], memFs({ [`${HOME}/.claude/CLAUDE.md`]: "claude" }), ctx()).entries;
    expect(loadedPaths(fallback)).toEqual([`${HOME}/.claude/CLAUDE.md`]);
  });

  test("lists global and project skills", () => {
    const fs = memFs({
      [`${HOME}/.config/opencode/skills/a/SKILL.md`]: "a",
      [`${CWD}/.opencode/skills/b/SKILL.md`]: "b",
    });
    const skills = entriesFor(resolveLoadMap([OPENCODE_LOAD_SPEC], fs, ctx()).entries, "skill").filter((entry) => entry.present);
    expect(skills.map((entry) => entry.path)).toEqual([
      `${HOME}/.config/opencode/skills/a/SKILL.md`,
      `${CWD}/.opencode/skills/b/SKILL.md`,
    ]);
  });
});

test("every rule cites a research source checked 2026-12-06", () => {
  for (const spec of [CLAUDE_CODE_LOAD_SPEC, CODEX_LOAD_SPEC, OPENCODE_LOAD_SPEC]) {
    for (const rule of spec.rules) {
      expect(rule.source.url).toMatch(/^https:\/\//);
      expect(rule.source.checkedAt).toBe("2026-12-06");
    }
  }
});
