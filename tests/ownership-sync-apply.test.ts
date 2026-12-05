import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, readlink, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planOpenCodeProfiles } from "../bin/opencode";
import { inspectFilesystemIdentity } from "../src/adapters/node-filesystem-identity";

const repoRoot = join(import.meta.dir, "..");

function runCli(
  home: string,
  runtimeHome: string,
  bridgeLog: string,
  ...args: string[]
) {
  return runCliIn(repoRoot, home, runtimeHome, bridgeLog, ...args);
}

function runCliIn(
  cwd: string,
  home: string,
  runtimeHome: string,
  bridgeLog: string,
  ...args: string[]
) {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", join(repoRoot, "bin", "distribute.ts"), ...args],
    cwd,
    env: {
      ...process.env,
      HOME: home,
      GENTLESMITH_HOME: runtimeHome,
      BRIDGE_LOG: bridgeLog,
      PATH: join(home, "bin"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function seedSingleTarget(
  root: string,
  destination: string,
  options: { mode?: "managed-block" | "per-fragment" | "opencode-agent"; name?: string } = {},
) {
  const home = join(root, "home");
  const runtimeHome = join(root, "runtime");
  const name = options.name ?? "fixture";
  await Promise.all([
    mkdir(join(runtimeHome, "profiles"), { recursive: true }),
    mkdir(join(runtimeHome, "fragments-local"), { recursive: true }),
    mkdir(join(runtimeHome, "targets"), { recursive: true }),
  ]);
  await Bun.write(join(runtimeHome, "fragments-local", `${name}.md`), "# Fixture behavior\n");
  await Bun.write(join(runtimeHome, "profiles", `${name}.yaml`), [
    `name: ${name}`,
    "include:",
    `  - ${name}`,
    "",
  ].join("\n"));
  await Bun.write(join(runtimeHome, "targets", `${name}.yaml`), [
    `agent: ${options.mode === "opencode-agent" ? "opencode" : options.mode === "per-fragment" ? "cursor" : "codex"}`,
    `profile: ${name}`,
    `destination: ${JSON.stringify(destination)}`,
    `mode: ${options.mode ?? "managed-block"}`,
    "enabled: true",
    "",
  ].join("\n"));
  return { home, runtimeHome, name, bridgeLog: join(root, "bridge.log") };
}

type DryRunTargetMode = "managed-block" | "per-fragment" | "opencode-agent";

async function seedForeignDryRunTarget(root: string, mode: DryRunTargetMode) {
  const name = mode.replace(/-agent$/, "");
  const destination = mode === "managed-block"
    ? join(root, "home", ".agent", "AGENTS.md")
    : mode === "per-fragment"
      ? join(root, "home", ".cursor", "rules")
      : join(root, "home", ".config", "opencode", "opencode.json");
  const fixture = await seedSingleTarget(root, destination, { mode, name });
  await Bun.write(join(fixture.runtimeHome, "profiles", "new.yaml"), [
    "name: new",
    "include:",
    `  - ${name}`,
    "",
  ].join("\n"));

  const files = new Map<string, string>();
  const links = new Map<string, string>();
  if (mode === "managed-block") {
    const backing = join(root, "home", ".agent", "foreign.md");
    await mkdir(join(root, "home", ".agent"), { recursive: true });
    await Bun.write(backing, "foreign managed destination\n");
    await symlink(backing, destination);
    files.set(backing, "foreign managed destination\n");
    links.set(destination, backing);
  } else if (mode === "per-fragment") {
    const fragment = join(destination, `${name}.mdc`);
    await mkdir(destination, { recursive: true });
    await Bun.write(fragment, "foreign fragment destination\n");
    files.set(fragment, "foreign fragment destination\n");
  } else {
    const backing = join(root, "home", ".config", "opencode", "foreign.json");
    const temporary = `${destination}.gentlesmith.tmp`;
    const config = `${JSON.stringify({ agent: { foreign: { prompt: "preserve" } } }, null, 2)}\n`;
    await mkdir(join(root, "home", ".config", "opencode"), { recursive: true });
    await Bun.write(backing, config);
    await symlink(backing, destination);
    await Bun.write(temporary, "foreign temporary owner\n");
    files.set(backing, config);
    files.set(temporary, "foreign temporary owner\n");
    links.set(destination, backing);
  }

  return { ...fixture, files, links };
}

async function expectForeignDryRunTargetUntouched(
  fixture: Awaited<ReturnType<typeof seedForeignDryRunTarget>>,
) {
  for (const [path, content] of fixture.files) expect(await readFile(path, "utf8")).toBe(content);
  for (const [path, target] of fixture.links) expect(await readlink(path)).toBe(target);
}

async function seedMixedPlan(root: string) {
  const home = join(root, "home");
  const runtimeHome = join(root, "runtime");
  const safeDestination = join(home, ".agent", "SAFE.md");
  const fragmentDirectory = join(home, ".cursor", "rules");
  const foreignFragment = join(fragmentDirectory, "shared.mdc");
  const bridgeLog = join(root, "bridge.log");
  const profiles = join(runtimeHome, "profiles");
  const fragments = join(runtimeHome, "fragments-local");
  const targets = join(runtimeHome, "targets");

  await Promise.all([
    mkdir(join(home, "bin"), { recursive: true }),
    mkdir(profiles, { recursive: true }),
    mkdir(fragments, { recursive: true }),
    mkdir(targets, { recursive: true }),
    mkdir(fragmentDirectory, { recursive: true }),
  ]);
  const fakeNpx = join(home, "bin", "npx");
  await Bun.write(fakeNpx, "#!/bin/sh\nprintf invoked > \"$BRIDGE_LOG\"\n");
  await chmod(fakeNpx, 0o755);
  await Bun.write(join(fragments, "shared.md"), "# Shared behavior\n");
  for (const name of ["old", "new"]) {
    await Bun.write(join(profiles, `${name}.yaml`), [
      `name: ${name}`,
      "include:",
      "  - shared",
      "skills:",
      "  - fixture/bridge",
      "",
    ].join("\n"));
  }
  await Bun.write(join(targets, "a-safe.yaml"), [
    "agent: codex",
    "profile: old",
    `destination: ${JSON.stringify(safeDestination)}`,
    "mode: managed-block",
    "enabled: true",
    "",
  ].join("\n"));
  await Bun.write(join(targets, "z-conflict.yaml"), [
    "agent: cursor",
    "profile: old",
    `destination: ${JSON.stringify(fragmentDirectory)}`,
    "mode: per-fragment",
    "enabled: true",
    "",
  ].join("\n"));
  await Bun.write(foreignFragment, "foreign whole-file owner\n");

  return {
    home,
    runtimeHome,
    safeDestination,
    foreignFragment,
    bridgeLog,
    targets,
  };
}

async function expectMixedPlanUntouched(
  fixture: Awaited<ReturnType<typeof seedMixedPlan>>,
  targetSnapshots: Map<string, string>,
) {
  expect(existsSync(fixture.safeDestination)).toBe(false);
  expect(await readFile(fixture.foreignFragment, "utf8")).toBe("foreign whole-file owner\n");
  expect(existsSync(join(fixture.runtimeHome, ".last-rendered"))).toBe(false);
  expect(existsSync(join(fixture.runtimeHome, "presets"))).toBe(false);
  expect(existsSync(join(fixture.runtimeHome, "discovery"))).toBe(false);
  expect(existsSync(fixture.bridgeLog)).toBe(false);
  for (const [path, content] of targetSnapshots) {
    expect(await readFile(path, "utf8")).toBe(content);
  }
}

describe("sync/apply ownership gate", () => {
  test("rejects ownership override flags before runtime bootstrap", async () => {
    for (const args of [
      ["sync", "--ownership-override", "claim@hash"],
      ["apply", "blank", "--override-reason", "take over"],
    ]) {
      const root = await mkdtemp(join(tmpdir(), "gentlesmith-ownership-flags-"));
      try {
        const runtimeHome = join(root, "runtime");
        const result = runCli(join(root, "home"), runtimeHome, join(root, "bridge.log"), ...args);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain("cannot bypass sync/apply ownership");
        expect(existsSync(runtimeHome)).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  for (const command of ["sync", "apply"] as const) {
    for (const mode of ["managed-block", "per-fragment", "opencode-agent"] as const) {
      test(`${command} dry-run writes only its ${mode} review preview`, async () => {
        const root = await mkdtemp(join(tmpdir(), `gentlesmith-ownership-${command}-${mode}-`));
        try {
          const fixture = await seedForeignDryRunTarget(root, mode);
          const args = command === "sync"
            ? ["sync", "--target", fixture.name]
            : ["apply", "new", "--target", fixture.name];

          const result = runCli(fixture.home, fixture.runtimeHome, fixture.bridgeLog, ...args);

          expect(result.exitCode).toBe(0);
          expect(await readFile(join(fixture.runtimeHome, ".last-rendered", `${fixture.name}.md`), "utf8")).not.toBeEmpty();
          await expectForeignDryRunTargetUntouched(fixture);
          expect(existsSync(join(fixture.runtimeHome, "presets"))).toBe(false);
          expect(existsSync(join(fixture.runtimeHome, "discovery"))).toBe(false);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });
    }
  }

  for (const command of ["sync", "apply"] as const) {
    test(`rejects ${command} --apply --install-skills before every write`, async () => {
      const root = await mkdtemp(join(tmpdir(), `gentlesmith-ownership-${command}-skills-`));
      try {
        const fixture = await seedMixedPlan(root);
        const targetPaths = [join(fixture.targets, "a-safe.yaml"), join(fixture.targets, "z-conflict.yaml")];
        const snapshots = new Map(await Promise.all(targetPaths.map(async (path) => [path, await readFile(path, "utf8")] as const)));
        const args = command === "sync"
          ? ["sync", "--apply", "--install-skills"]
          : ["apply", "new", "--apply", "--install-skills"];

        const result = runCli(fixture.home, fixture.runtimeHome, fixture.bridgeLog, ...args);

        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain("unsupported target deployment route");
        await expectMixedPlanUntouched(fixture, snapshots);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  test("keeps dry-run skill installation informational without invoking npx", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-ownership-skills-dry-run-"));
    try {
      const fixture = await seedMixedPlan(root);
      const safeBefore = existsSync(fixture.safeDestination);
      const foreignBefore = await readFile(fixture.foreignFragment, "utf8");

      const result = runCli(fixture.home, fixture.runtimeHome, fixture.bridgeLog, "sync", "--install-skills");

      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toContain("would install: fixture/bridge");
      expect(result.stdout.toString()).toContain("gentlesmith skills install");
      expect(result.stdout.toString()).not.toContain("--apply --install-skills");
      expect(existsSync(fixture.bridgeLog)).toBe(false);
      expect(existsSync(fixture.safeDestination)).toBe(safeBefore);
      expect(await readFile(fixture.foreignFragment, "utf8")).toBe(foreignBefore);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("blocks malformed Synaptic markers on the operation destination", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-ownership-synaptic-malformed-"));
    try {
      const destination = join(root, "home", ".agent", "AGENTS.md");
      const fixture = await seedSingleTarget(root, destination);
      const malformed = "<!-- BEGIN:SYNAPTIC -->\nunclosed\n";
      await mkdir(join(destination, ".."), { recursive: true });
      await Bun.write(destination, malformed);

      const result = runCli(fixture.home, fixture.runtimeHome, fixture.bridgeLog, "sync", "--target", fixture.name);

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("malformed managed regions");
      expect(await readFile(destination, "utf8")).toBe(malformed);
      expect(existsSync(join(fixture.runtimeHome, ".last-rendered"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("plans every OpenCode selector mutation and the exact temporary write path", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-ownership-opencode-plan-"));
    try {
      const configPath = join(root, "opencode.json");
      await Bun.write(configPath, `${JSON.stringify({
        default_agent: "gentlesmith-stale",
        agent: {
          "gentlesmith-stale": { prompt: "stale" },
          foreign: { prompt: "preserve" },
        },
      }, null, 2)}\n`);

      const plan = await planOpenCodeProfiles(configPath, [{
        profile: { name: "current", include: [] },
        prompt: "current prompt",
      }]);

      expect(plan.selectorMutations).toEqual([
        { operation: "set", selector: "$.agent.gentlesmith-current" },
        { operation: "remove", selector: "$.agent.gentlesmith-stale" },
        { operation: "remove", selector: "$.default_agent" },
      ]);
      expect(plan.temporaryPath).toBe(`${configPath}.gentlesmith.tmp`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("canonical identity keeps hardlink aliases on the same ownership resource", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-ownership-hardlink-"));
    try {
      const first = join(root, "first.md");
      const alias = join(root, "alias.md");
      await Bun.write(first, "shared inode\n");
      await link(first, alias);
      const input = (lexicalPath: string) => ({
        lexicalPath,
        home: root,
        cwd: root,
        caseMode: "sensitive" as const,
      });

      const [left, right] = await Promise.all([
        inspectFilesystemIdentity(input(first)),
        inspectFilesystemIdentity(input(alias)),
      ]);

      expect(left.resourceKeys[0]).toStartWith("inode:");
      expect(right.resourceKeys[0]).toBe(left.resourceKeys[0]);
      expect(left.semanticAliasIds).toEqual([]);
      expect(right.semanticAliasIds).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
