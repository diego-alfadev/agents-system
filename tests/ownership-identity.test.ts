import { afterEach, describe, expect, test } from "bun:test";
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  inspectFilesystemIdentity,
  primaryFilesystemResourceKey,
  revalidateFilesystemIdentity,
} from "../src/adapters/node-filesystem-identity";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith-ownership-"));
  roots.push(root);
  return root;
}

describe("node filesystem identity", () => {
  test("prefers inode, then canonical path, and uses aliases only as fallback", () => {
    const resourceKeys = ["path:/tmp/agent", "inode:7:9", "alias:agent:global"];

    expect(primaryFilesystemResourceKey(resourceKeys)).toBe("inode:7:9");
    expect(primaryFilesystemResourceKey(["alias:z", "path:/tmp/agent", "alias:a"]))
      .toBe("path:/tmp/agent");
    expect(primaryFilesystemResourceKey(["alias:z", "alias:a"])).toBe("alias:a");
    expect(resourceKeys).toEqual(["path:/tmp/agent", "inode:7:9", "alias:agent:global"]);
    expect(primaryFilesystemResourceKey([])).toBeUndefined();
  });

  test("expands HOME and derives a missing identity from the nearest real ancestor", async () => {
    const root = await fixtureRoot();
    const home = join(root, "home");
    const cwd = join(root, "cwd");
    const existing = join(home, "agents");
    await Promise.all([mkdir(existing, { recursive: true }), mkdir(cwd)]);

    const identity = await inspectFilesystemIdentity({
      lexicalPath: "$HOME/agents/missing/profile.md",
      home,
      cwd,
      caseMode: "sensitive",
      allowedRoot: home,
    });

    expect(identity.absolutePath).toBe(join(existing, "missing/profile.md"));
    expect(identity.exists).toBe(false);
    expect(identity.nearestExistingPath).toBe(existing);
    expect(identity.realNearestExistingPath).toBe(await realpath(existing));
    expect(identity.suffixSegments).toEqual(["missing", "profile.md"]);
    expect(identity.canonicalPath).toBe(join(await realpath(existing), "missing/profile.md"));
    expect(identity.blocked).toBe(false);
  });

  test("uses device and inode identity to recognize hardlink aliases", async () => {
    const root = await fixtureRoot();
    const first = join(root, "first.md");
    const second = join(root, "second.md");
    await writeFile(first, "same bytes");
    await link(first, second);

    const inputs = [first, second].map((lexicalPath, index) => ({
      lexicalPath,
      home: root,
      cwd: root,
      caseMode: "sensitive" as const,
      allowedRoot: root,
      semanticAliasIds: [`agent:alias-${index}`],
    }));
    const [a, b] = await Promise.all(inputs.map(inspectFilesystemIdentity));

    expect(a.inodeKey).toBe(b.inodeKey);
    expect(a.resourceKeys).toContain(a.inodeKey!);
    expect(b.resourceKeys).toContain(a.inodeKey!);
    expect(a.resourceKeys).toContain("alias:agent:alias-0");
    expect(b.resourceKeys).toContain("alias:agent:alias-1");
    expect(primaryFilesystemResourceKey(a.resourceKeys)).toBe(a.inodeKey);
    expect(primaryFilesystemResourceKey(b.resourceKeys)).toBe(a.inodeKey);
    expect(a.absolutePath).not.toBe(b.absolutePath);
  });

  test("applies injected case behavior per root without OS inference", async () => {
    const root = await fixtureRoot();
    const base = {
      home: root,
      cwd: root,
      allowedRoot: root,
    };

    const sensitiveUpper = await inspectFilesystemIdentity({
      ...base,
      lexicalPath: "Missing/Agent.md",
      caseMode: "sensitive",
    });
    const sensitiveLower = await inspectFilesystemIdentity({
      ...base,
      lexicalPath: "missing/agent.md",
      caseMode: "sensitive",
    });
    const insensitiveUpper = await inspectFilesystemIdentity({
      ...base,
      lexicalPath: "Missing/Agent.md",
      caseMode: "insensitive",
    });
    const insensitiveLower = await inspectFilesystemIdentity({
      ...base,
      lexicalPath: "missing/agent.md",
      caseMode: "insensitive",
    });
    const unknown = await inspectFilesystemIdentity({
      ...base,
      lexicalPath: "Missing/Agent.md",
      caseMode: "unknown",
    });

    expect(sensitiveUpper.comparisonPath).not.toBe(sensitiveLower.comparisonPath);
    expect(insensitiveUpper.comparisonPath).toBe(insensitiveLower.comparisonPath);
    expect(unknown.comparisonPath).toBe(insensitiveUpper.comparisonPath);
    expect(unknown.casePolicyVerified).toBe(false);
    expect(unknown.diagnostics.map(({ code }) => code)).toEqual(["unknown-case-behavior"]);
    expect(unknown.blocked).toBe(false);
  });

  test("retains sorted semantic aliases as identity keys", async () => {
    const root = await fixtureRoot();
    const identity = await inspectFilesystemIdentity({
      lexicalPath: "agents.md",
      home: root,
      cwd: root,
      caseMode: "sensitive",
      semanticAliasIds: ["codex:global-agents", "codex:global-agents", "agents:personal"],
    });

    expect(identity.semanticAliasIds).toEqual(["agents:personal", "codex:global-agents"]);
    expect(identity.resourceKeys).toEqual(expect.arrayContaining([
      "alias:agents:personal",
      "alias:codex:global-agents",
    ]));
  });

  test("blocks final, dangling, and root-escaping symlinks but records safe ancestor links", async () => {
    const root = await fixtureRoot();
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    await Promise.all([mkdir(join(allowed, "real"), { recursive: true }), mkdir(outside)]);
    await writeFile(join(allowed, "real", "agent.md"), "agent");
    await symlink(join(allowed, "real", "agent.md"), join(allowed, "final-link"));
    await symlink(join(allowed, "missing"), join(allowed, "dangling-link"));
    await symlink(outside, join(allowed, "escape"));
    await symlink(join(allowed, "real"), join(allowed, "safe"));

    const inspect = (lexicalPath: string) => inspectFilesystemIdentity({
      lexicalPath,
      home: root,
      cwd: root,
      caseMode: "sensitive",
      allowedRoot: allowed,
    });
    const [finalLink, dangling, escaping, safe] = await Promise.all([
      inspect(join(allowed, "final-link")),
      inspect(join(allowed, "dangling-link")),
      inspect(join(allowed, "escape", "new.md")),
      inspect(join(allowed, "safe", "agent.md")),
    ]);

    expect(finalLink.diagnostics.map(({ code }) => code)).toContain("final-symlink");
    expect(dangling.diagnostics.map(({ code }) => code)).toContain("dangling-symlink");
    expect(escaping.diagnostics.map(({ code }) => code)).toContain("escaping-symlink");
    expect(finalLink.blocked && dangling.blocked && escaping.blocked).toBe(true);
    expect(safe.blocked).toBe(false);
    expect(safe.symlinkPaths).toEqual([join(allowed, "safe")]);
    expect(safe.canonicalPath).toBe(join(await realpath(join(allowed, "real")), "agent.md"));
  });

  test("revalidation reports deterministic identity drift", async () => {
    const root = await fixtureRoot();
    const target = join(root, "later.md");
    const before = await inspectFilesystemIdentity({
      lexicalPath: target,
      home: root,
      cwd: root,
      caseMode: "sensitive",
      allowedRoot: root,
    });
    await writeFile(target, "created after planning");

    const result = await revalidateFilesystemIdentity(before);

    expect(result.valid).toBe(false);
    expect(result.changedFields).toEqual(["exists", "inodeKey", "resourceKeys"]);
    expect(result.current.lexicalPath).toBe(target);
  });
});
