import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveRuntimePaths } from "../bin/runtime";
import { checkGuideTargets } from "../src/application/guide-check";
import { createTargetDefinition } from "../src/application/target-registration";

const repo = join(import.meta.dir, "..");
const START = "<!-- gentle-ai-overlay:gentlesmith -->";
const END = "<!-- /gentle-ai-overlay:gentlesmith -->";

// Shaped like a real pre-tool personal CLAUDE.md that gentle-ai later appended its memory protocol to.
const APRIL = [
  "# Persona",
  "",
  "Senior technical assistant: precise, direct, not a yes-man.",
  "",
  "## Safety",
  "",
  "- Ask before deleting files or branches.",
  "- Never commit secrets.",
  "",
  "## Commits",
  "",
  "Conventional commits only; imperative mood.",
  "",
  "<!-- gentle-ai:engram-protocol -->",
  "## Engram Persistent Memory",
  "",
  "Save decisions proactively with mem_save.",
  "<!-- /gentle-ai:engram-protocol -->",
  "",
].join("\n");

const FOREIGN = "<!-- gentle-ai:engram-protocol -->\nMemory body\n<!-- /gentle-ai:engram-protocol -->\n";

interface Options { install?: "registered" | "unregistered" | false; profile?: string; unsupportedGentleAi?: boolean }

async function fixture(destinationBytes: string | null, options: Options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "guide-check-")));
  const runtime = join(root, "runtime"), home = join(root, "home"), pathDir = join(root, "path");
  const destination = join(home, ".claude", "CLAUDE.md");
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(pathDir);
  if (destinationBytes !== null) await writeFile(destination, destinationBytes);
  const definition = Buffer.from([
    "agent: claude", `profile: ${options.profile ?? "existing-profile"}`, `destination: ${JSON.stringify(destination)}`,
    "mode: prepend", "enabled: true", "",
  ].join("\n"));
  const install = options.install ?? "registered";
  if (install === "registered") await mkdir(join(runtime, "targets"), { recursive: true });
  if (install === "registered") await createTargetDefinition(runtime, "claude", definition);
  if (install === "unregistered") {
    await mkdir(join(runtime, "targets"), { recursive: true });
    await writeFile(join(runtime, "targets", "claude.yaml"), definition);
  }
  if (options.unsupportedGentleAi) {
    const binary = join(root, "Cellar", "gentle-ai", "9.9.9", "bin", "gentle-ai");
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, `#!/bin/sh\nprintf executed > ${JSON.stringify(join(root, "executed"))}\n`);
    await chmod(binary, 0o755);
    await writeFile(join(root, "Cellar", "gentle-ai", "9.9.9", "INSTALL_RECEIPT.json"), JSON.stringify({
      source: { tap: "gentleman-programming/tap", spec: "stable", versions: { stable: "9.9.9" } } }));
    await mkdir(join(home, ".gentle-ai"), { recursive: true });
    await writeFile(join(home, ".gentle-ai", "state.json"), JSON.stringify({ installed_agents: ["claude-code"], persona: "custom" }));
    await symlink(binary, join(pathDir, "gentle-ai"));
  }
  // Bun's own transpiler cache would otherwise land under HOME and mask what Gentlesmith writes.
  const env = { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, PATH: pathDir, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  const run = (args: string[]) => Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), ...args],
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const check = (target?: string) => {
    const result = run(["guide", "--check", ...(target ? ["--target", target] : []), "--json"]);
    expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
    return JSON.parse(result.stdout.toString()) as { schema: string; targets: Array<{ target: string; path: string | null; case: string; reason: string; next: { command: string | null; writes: string } }> };
  };
  return { root, runtime, home, destination, run, check };
}

function json(result: { exitCode: number; stdout: Uint8Array; stderr: Uint8Array }) {
  expect([result.exitCode, Buffer.from(result.stderr).toString()]).toEqual([0, ""]);
  return JSON.parse(Buffer.from(result.stdout).toString());
}

async function treeHash(root: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (dir: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name), info = await lstat(path);
      hash.update(`${path}\0${info.mode}\0${info.mtimeMs}\0`);
      if (info.isSymbolicLink()) hash.update(await readlink(path));
      else if (info.isDirectory()) await walk(path);
      else hash.update(await readFile(path));
    }
  };
  await walk(root);
  return hash.digest("hex");
}

async function withFixture(bytes: string | null, options: Options, body: (s: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const s = await fixture(bytes, options);
  try { await body(s); } finally { await rm(s.root, { recursive: true, force: true }); }
}

describe("gentlesmith guide --check", () => {
  test("hand-written CLAUDE.md with a trailing gentle-ai region recommends adopt, and adopt agrees", () =>
    withFixture(APRIL, {}, async s => {
      const report = s.check("claude");
      expect(report.schema).toBe("gentlesmith.guide-check/v1");
      expect(report.targets).toHaveLength(1);
      const [claude] = report.targets;
      expect(claude!.target).toBe("claude");
      expect(claude!.path).toBe(s.destination);
      expect(claude!.case).toBe("hand-written");
      expect(claude!.next.command).toBe("gentlesmith adopt --target 'claude'");
      expect(claude!.next.writes).toContain("draft");
      expect(claude!.next.writes).toContain("not changed");
      const adopted = json(s.run(["adopt", "--target", "claude", "--json"]));
      expect(adopted.conflicts).toEqual([]);
    }));

  test("a missing destination is the fresh path; a v1-bound target previews its bound manifest", async () => {
    await withFixture(null, {}, async s => {
      const [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("empty");
      expect(claude!.next.command).toBe("gentlesmith forge");
    });
    await withFixture("  \n", { profile: "/profiles/mine/gentlesmith.profile.yaml" }, async s => {
      const [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("empty");
      expect(claude!.next.command).toBe("gentlesmith v1 preview --profile '/profiles/mine/gentlesmith.profile.yaml' --target 'claude'");
      expect(claude!.next.writes).toContain("preview");
    });
  });

  test("a gentle-ai-only file takes the fresh path that keeps the gentle-ai regions", () =>
    withFixture(FOREIGN, {}, async s => {
      const [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("gentle-ai-only");
      expect(claude!.next.command).toBe("gentlesmith forge");
      expect(claude!.reason).toContain("gentle-ai");
    }));

  test("legacy Gentlesmith output on a registered target recommends adopt, and adopt agrees", async () => {
    for (const legacy of [
      `${START}\nOld render\n${END}\n`,
      "<!-- agents-system:start profile=jarvis -->\nOld\n<!-- agents-system:end -->\n",
    ]) {
      await withFixture(legacy, {}, async s => {
        const [claude] = s.check("claude").targets;
        expect(claude!.case).toBe("legacy-gentlesmith");
        expect(claude!.reason).toContain("reads only that region's interior");
        expect(claude!.next.command).toBe("gentlesmith adopt --target 'claude'");
        expect(claude!.next.writes).toContain("not changed until you run the returned v1 apply");
        expect(json(s.run(["adopt", "--target", "claude", "--json"])).conflicts).toEqual([]);
      });
    }
  });

  test("legacy Gentlesmith output on an unregistered target names the registration review first", () =>
    withFixture(`${START}\nOld render\n${END}\n`, { install: "unregistered" }, async s => {
      const [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("legacy-gentlesmith");
      expect(claude!.next.command).toContain("gentlesmith target adopt");
    }));

  test("an adopted and applied target is managed-in-sync, then managed-drifted after an edit", () =>
    withFixture(APRIL, {}, async s => {
      const adopted = json(s.run(["adopt", "--target", "claude", "--json"]));
      expect(json(s.run(adopted.nextActionJson.replace(/^gentlesmith /, "").split(" ").map((arg: string) => arg.replace(/^'|'$/g, "")))).status).toBe("applied");
      const synced = s.check("claude").targets[0]!;
      expect(synced.case).toBe("managed-in-sync");
      expect(synced.next.writes).toBe("nothing");
      await writeFile(s.destination, (await readFile(s.destination, "utf8")).replace("Never commit", "Never ever commit"));
      const drifted = s.check("claude").targets[0]!;
      expect(drifted.case).toBe("managed-drifted");
      expect(drifted.next.command).toBe(`gentlesmith v1 preview --profile '${adopted.draft.manifest}' --target 'claude'`);
    }));

  test.each([
    ["split hand-written content", `Intro\n\n${FOREIGN}\nTail\n`, {}, "split around foreign managed regions"],
    ["malformed markers", "Intro\n<!-- gentle-ai:persona -->\nno close\n", {}, "malformed managed-region markers"],
    ["an unsupported gentle-ai release", APRIL, { unsupportedGentleAi: true }, "gentle-ai 9.9.9 is not a supported version"],
  ] as Array<[string, string, Options, string]>)("refuses %s with the precise reason", (_label, bytes, options, reason) =>
    withFixture(bytes, options, async s => {
      const [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("refused");
      expect(claude!.reason).toContain(reason);
      expect(claude!.next.command).toBeNull();
    }));

  test("a symlinked destination is refused naming the link and its target, and adopt agrees", () =>
    withFixture(null, {}, async s => {
      const real = join(s.home, "dotfiles", "CLAUDE.md");
      await mkdir(dirname(real), { recursive: true });
      await writeFile(real, APRIL);
      await symlink(real, s.destination);
      const [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("refused");
      expect(claude!.reason).toContain("symbolic link");
      expect(claude!.reason).toContain(real);
      expect(claude!.reason).toContain("replace the link with the file");
      expect(claude!.next.command).toBeNull();
      const adopted = s.run(["adopt", "--target", "claude", "--json"]);
      expect(adopted.exitCode).not.toBe(0);
      expect(adopted.stderr.toString()).toContain("final-symlink");
      expect(await readFile(real, "utf8")).toBe(APRIL);
    }));

  test("dangling and non-regular symlinked destinations are refused with a precise reason", () =>
    withFixture(null, {}, async s => {
      const missing = join(s.home, "dotfiles", "gone.md");
      await symlink(missing, s.destination);
      let [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("refused");
      expect(claude!.reason).toContain(`symbolic link to ${missing}, which does not exist`);
      await rm(s.destination);
      await mkdir(join(s.home, "dotfiles"), { recursive: true });
      await symlink(join(s.home, "dotfiles"), s.destination);
      [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("refused");
      expect(claude!.reason).toContain("not a regular file");
    }));

  test("a symlink loop is refused for that target with its errno while other targets are still reported", () =>
    withFixture(null, {}, async s => {
      await symlink(s.destination, s.destination);
      const codexDestination = join(s.home, ".codex", "AGENTS.md");
      await createTargetDefinition(s.runtime, "codex", Buffer.from([
        "agent: codex", "profile: existing-profile", `destination: ${JSON.stringify(codexDestination)}`,
        "mode: prepend", "enabled: true", "",
      ].join("\n")));
      const report = s.check();
      const claude = report.targets.find(target => target.target === "claude")!;
      expect(claude.case).toBe("refused");
      expect(claude.path).toBe(s.destination);
      expect(claude.reason).toContain(`The destination ${s.destination} cannot be inspected (ELOOP)`);
      expect(claude.reason).toContain("symbolic link loop");
      expect(claude.next.command).toBeNull();
      expect(report.targets.find(target => target.target === "codex")!.case).toBe("empty");
    }));

  test.skipIf(process.getuid?.() === 0)("an unreadable parent directory is refused with EACCES and a precise reason", () =>
    withFixture(APRIL, {}, async s => {
      const parent = dirname(s.destination);
      await chmod(parent, 0o000);
      try {
        const [claude] = s.check("claude").targets;
        expect(claude!.case).toBe("refused");
        expect(claude!.reason).toContain(`The destination ${s.destination} cannot be inspected (EACCES)`);
        expect(claude!.reason).toContain("permission");
        expect(claude!.next.command).toBeNull();
      } finally { await chmod(parent, 0o755); }
    }));

  describe("a supported gentle-ai whose state cannot be used", () => {
    const checkWithState = async (s: Awaited<ReturnType<typeof fixture>>) => {
      const previous = process.env.GENTLESMITH_HOME;
      process.env.GENTLESMITH_HOME = s.runtime;
      let paths;
      try { paths = resolveRuntimePaths(); }
      finally { if (previous === undefined) delete process.env.GENTLESMITH_HOME; else process.env.GENTLESMITH_HOME = previous; }
      const report = await checkGuideTargets(paths, { target: "claude" }, {
        home: s.home,
        observeGentleAi: async () => ({ status: "verified" as const, version: "4.2.0", sources: [] }),
        supportedGentleAiVersions: ["4.2.0"],
      });
      return report.targets[0]!;
    };
    const statePath = (s: { home: string }) => join(s.home, ".gentle-ai", "state.json");

    test("a missing state names the gentle-ai command that rewrites it and why writes are refused", () =>
      withFixture(APRIL, {}, async s => {
        const claude = await checkWithState(s);
        expect(claude.case).toBe("refused");
        expect(claude.reason).toContain(`gentle-ai 4.2.0 state (${statePath(s)}) is missing`);
        expect(claude.reason).toContain("gentle-ai sync");
        expect(claude.reason).toContain("gentle-ai install");
        expect(claude.reason).toContain("which agent files and regions gentle-ai owns");
        expect(claude.next.command).toBeNull();
      }));

    test("a corrupt state is reported as corrupt, not missing", () =>
      withFixture(APRIL, {}, async s => {
        await mkdir(dirname(statePath(s)), { recursive: true });
        await writeFile(statePath(s), JSON.stringify({ installed_agents: null }));
        const claude = await checkWithState(s);
        expect(claude.case).toBe("refused");
        expect(claude.reason).toContain("is corrupt");
        expect(claude.reason).not.toContain("is missing");
        expect(claude.reason).toContain("gentle-ai sync");
        expect(claude.next.command).toBeNull();
      }));

    test.skipIf(process.getuid?.() === 0)("an unreadable state names its errno", () =>
      withFixture(APRIL, {}, async s => {
        await mkdir(dirname(statePath(s)), { recursive: true });
        await writeFile(statePath(s), JSON.stringify({ installed_agents: ["claude-code"], persona: "custom" }));
        await chmod(statePath(s), 0o000);
        const claude = await checkWithState(s);
        expect(claude.case).toBe("refused");
        expect(claude.reason).toContain("cannot be read (EACCES)");
        expect(claude.reason).not.toContain("is missing");
        expect(claude.next.command).toBeNull();
      }));
  });

  test("an unregistered target points at the registration review first", () =>
    withFixture(APRIL, { install: "unregistered" }, async s => {
      const [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("hand-written");
      expect(claude!.next.command).toBe(`GENTLESMITH_HOME='${s.runtime}' gentlesmith target adopt 'claude'`);
      expect(claude!.next.writes).toContain("registration");
    }));

  test("an unreadable registration is refused with its own reason, not reported as unregistered", () =>
    withFixture(APRIL, {}, async s => {
      await writeFile(join(s.runtime, ".target-authority", "records", "claude.json"), "{ not json");
      const [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("refused");
      expect(claude!.reason).toContain("Target claude registration is stale or invalid");
      expect(claude!.reason).toContain("JSON Parse error");
      expect(claude!.reason).not.toContain("must be registered first");
      expect(claude!.next.command).toBe(`GENTLESMITH_HOME='${s.runtime}' gentlesmith target adopt 'claude'`);
      expect(claude!.next.writes).toContain("cannot be read");
    }));

  test("a registration made stale by a definition edit points at re-registration, which clears it", () =>
    withFixture(APRIL, {}, async s => {
      const definition = join(s.runtime, "targets", "claude.yaml");
      await writeFile(definition, (await readFile(definition, "utf8")).replace("existing-profile", "edited-profile"));
      const [claude] = s.check("claude").targets;
      expect(claude!.case).toBe("refused");
      expect(claude!.reason).toContain("registration is stale or invalid");
      expect(claude!.next.command).toBe(`GENTLESMITH_HOME='${s.runtime}' gentlesmith target adopt 'claude'`);
      const preview = s.run(["target", "adopt", "claude"]);
      expect(preview.exitCode).toBe(0);
      const hash = /Preview SHA-256: (\w+)/.exec(preview.stdout.toString())![1]!;
      expect(s.run(["target", "adopt", "claude", "--confirm-preview-hash", hash, "--apply"]).exitCode).toBe(0);
      expect(s.check("claude").targets[0]!.case).toBe("hand-written");
    }));

  test("without installed targets it checks the supported templates and starts with target add", () =>
    withFixture(APRIL, { install: false }, async s => {
      const report = s.check();
      expect(report.targets.map(target => [target.target, target.case])).toEqual([
        ["claude", "hand-written"], ["codex", "empty"], ["opencode-agents", "empty"], ["opencode", "refused"],
      ]);
      expect(report.targets[0]!.next.command).toBe("gentlesmith target add 'claude'");
      expect(report.targets[3]!.reason).toContain("opencode-agent");
    }));

  test("human output names the case, why, the exact next command and what it changes", () =>
    withFixture(APRIL, {}, async s => {
      const result = s.run(["guide", "--check", "--target", "claude"]);
      expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
      const out = result.stdout.toString();
      expect(out).toContain("claude");
      expect(out).toContain("Case: hand-written");
      expect(out).toContain("Why: ");
      expect(out).toContain("Next: gentlesmith adopt --target 'claude'");
      expect(out).toContain("Changes: ");
      expect(out).toContain("This check changed nothing.");
    }));

  test("the check writes nothing anywhere, without a TTY", () =>
    withFixture(APRIL, { install: "unregistered", unsupportedGentleAi: true }, async s => {
      const before = await treeHash(s.root);
      s.check();
      s.check("claude");
      expect(s.run(["guide", "--check"]).exitCode).toBe(0);
      expect(await treeHash(s.root)).toBe(before);
    }));

  test("rejects unknown flags", () =>
    withFixture(null, {}, async s => {
      const result = s.run(["guide", "--check", "--apply"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("Usage: gentlesmith guide --check");
    }));
});
