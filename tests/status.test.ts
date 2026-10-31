import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLOCK_END, BLOCK_START, resolveRuntimePaths } from "../bin/runtime";
import { observeDeploymentStatus } from "../src/application/deployment-status";
import { snapshotRegular } from "../src/application/profile-v1-transaction";
import { renderManagedMarkdown } from "../src/adapters/markdown-managed-block";
import { loadProfileManifest } from "../src/domain/profile";
import { buildResourceGraph } from "../src/domain/resource-graph";

const repo = join(import.meta.dir, "..");

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-status-")));
  const home = join(root, "home");
  const runtime = join(root, "runtime");
  const profile = join(root, "gentlesmith.profile.yaml");
  const artifact = join(root, "rule.md");
  const destination = join(root, "AGENTS.md");
  await mkdir(home);
  await mkdir(join(runtime, "targets"), { recursive: true });
  await Bun.write(profile, "schemaVersion: 1\nname: desired-profile\nartifacts:\n  - ref: rule.md\ntargets:\n  codex:\n    adapter: markdown-managed-block\n");
  await Bun.write(artifact, "---\nname: safety\ntype: rule\ndescription: Test safety rule.\n---\nPreserve unrelated work.\n");
  const graph = await buildResourceGraph(await loadProfileManifest(profile), { baseDir: root });
  const block = Buffer.from(`${BLOCK_START}\n\n${renderManagedMarkdown({ graph, targetName: "codex" }).content.trim()}\n\n${BLOCK_END}`);
  await Bun.write(destination, Buffer.concat([Buffer.from("Human instructions.\n\n"), block, Buffer.from("\n")]));
  const target = join(runtime, "targets", "codex.yaml");
  await Bun.write(target, `agent: codex\nprofile: ${JSON.stringify(profile)}\ndestination: ${JSON.stringify(destination)}\nmode: managed-block\nenabled: true\n`);
  return { root, home, runtime, profile, artifact, destination, target, block };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function cli(state: Pick<Fixture, "home" | "runtime">, args = ["status", "--json"]) {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", join(repo, "bin/distribute.ts"), ...args],
    cwd: repo,
    env: { HOME: state.home, GENTLESMITH_HOME: state.runtime, PATH: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "" },
    stdout: "pipe", stderr: "pipe",
  });
}

function report(state: Fixture) {
  const result = cli(state);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout.toString());
}

async function files(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of await readdir(root, { recursive: true })) {
    const path = join(root, name);
    try { out[name] = (await readFile(path)).toString("base64"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EISDIR") throw error; }
  }
  return out;
}

describe("status CLI", () => {
  test("help surfaces the scan and neutral import first-run path", async () => {
    const state = await fixture();
    try {
      const result = cli(state, ["--help"]);
      expect(result.exitCode).toBe(0);
      const out = result.stdout.toString();
      expect(out).toContain("gentlesmith scan");
      expect(out).toContain("gentlesmith coach cleanup");
      expect(out).toContain("gentlesmith import jarvis");
      expect(out).toContain("draft a neutral modular profile");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("does not bootstrap an absent runtime, including JSON", async () => {
    const state = await fixture();
    try {
      await rm(state.runtime, { recursive: true });
      const result = cli(state, ["status"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("No installed targets found.");
      expect(existsSync(state.runtime)).toBe(false);
      expect(report(state).targets).toEqual([]);
      expect(existsSync(state.runtime)).toBe(false);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("observes actual renderer equality without registration, writes or previews", async () => {
    const state = await fixture();
    try {
      const before = await files(state.root);
      const target = report(state).targets[0];
      expect(target).toMatchObject({ name: "codex", profile: state.profile, enabled: true, syncState: "in-sync" });
      expect(await files(state.root)).toEqual(before);
      expect(existsSync(join(state.runtime, ".target-authority"))).toBe(false);
      const text = cli(state, ["status"]).stdout.toString();
      expect(text).toContain("desired profile");
      expect(text).toContain("observed");
      expect(text).toContain("in-sync");
      expect(text).not.toContain("--apply");
      expect(text).not.toContain("--force");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test.each(["artifact", "manifest", "region", "region-crlf"])("reports %s byte drift against the current binding", async (kind) => {
    const state = await fixture();
    try {
      if (kind === "artifact") await Bun.write(state.artifact, (await readFile(state.artifact, "utf8")).replace("Preserve", "Protect"));
      if (kind === "manifest") await Bun.write(state.profile, (await readFile(state.profile, "utf8")).replace("- ref: rule.md", "- ref: rule.md\n    overrides:\n      markdown-managed-block:\n        title: Changed title"));
      if (kind === "region") await Bun.write(state.destination, state.block.toString().replace("Preserve", "Protect"));
      if (kind === "region-crlf") await Bun.write(state.destination, state.block.toString().replaceAll("\n", "\r\n"));
      expect(report(state).targets[0].syncState).toBe("drifted");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test.each(["managed-block", "prepend"])("ignores opaque foreign bytes and existing block placement for %s", async (mode) => {
    const state = await fixture();
    try {
      await Bun.write(state.target, (await readFile(state.target, "utf8")).replace("mode: managed-block", `mode: ${mode}`));
      const foreign = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xff]), Buffer.from("Foreign instructions.\r\n\n")]);
      const bytes = Buffer.concat([foreign, state.block, Buffer.from("\r\nHuman tail.\r\n")]);
      await Bun.write(state.destination, bytes);
      expect(report(state).targets[0].syncState).toBe("in-sync");
      expect(await readFile(state.destination)).toEqual(bytes);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test.each(["missing", "unmanaged", "foreign-only"])("distinguishes safely observed %s", async (kind) => {
    const state = await fixture();
    try {
      if (kind === "missing") await rm(state.destination);
      else await Bun.write(state.destination, kind === "foreign-only" ? "<!-- gentle-ai:config -->\nForeign.\n<!-- /gentle-ai:config -->\n" : "Human only.\n");
      expect(report(state).targets[0].syncState).toBe(kind === "foreign-only" ? "unmanaged" : kind);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("keeps enabled separate from observed equality", async () => {
    const state = await fixture();
    try {
      await Bun.write(state.target, (await readFile(state.target, "utf8")).replace("enabled: true", "enabled: false"));
      expect(report(state).targets[0]).toMatchObject({ enabled: false, syncState: "in-sync" });
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test.each(["malformed", "duplicate", "destination-symlink", "destination-directory", "manifest-symlink", "artifact-symlink", "unrenderable", "legacy", "per-fragment", "opencode-agent", "adapter", "invalid-target"])("reports %s as unknown rather than current/unmanaged", async (kind) => {
    const state = await fixture();
    try {
      if (kind === "malformed") await Bun.write(state.destination, BLOCK_START);
      if (kind === "duplicate") await Bun.write(state.destination, Buffer.concat([state.block, Buffer.from("\n"), state.block]));
      if (kind === "destination-directory") { await rm(state.destination); await mkdir(state.destination); }
      if (kind.endsWith("-symlink")) {
        const path = kind === "destination-symlink" ? state.destination : kind === "manifest-symlink" ? state.profile : state.artifact;
        const bytes = await readFile(path);
        await rm(path);
        await Bun.write(`${path}.real`, bytes);
        await symlink(`${path}.real`, path);
      }
      if (kind === "unrenderable") await rm(state.artifact);
      if (kind === "legacy") await Bun.write(state.target, (await readFile(state.target, "utf8")).replace(JSON.stringify(state.profile), "jarvis"));
      if (kind === "per-fragment" || kind === "opencode-agent") await Bun.write(state.target, (await readFile(state.target, "utf8")).replace("mode: managed-block", `mode: ${kind}`));
      if (kind === "adapter") await Bun.write(state.profile, (await readFile(state.profile, "utf8")).replace("markdown-managed-block", "opencode-agent"));
      if (kind === "invalid-target") await Bun.write(state.target, "agent: [invalid\n");
      const target = report(state).targets[0];
      expect(target.name).toBe("codex");
      expect(target.syncState).toBe("unknown");
      expect(target.warnings.length).toBeGreaterThan(0);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test("does not treat an unreadable destination as unmanaged", async () => {
    const state = await fixture();
    try {
      await chmod(state.destination, 0);
      expect(report(state).targets[0].syncState).toBe("unknown");
    } finally { await chmod(state.destination, 0o600); await rm(state.root, { recursive: true, force: true }); }
  });

  test("rejects mutation flags without changing files", async () => {
    const state = await fixture();
    try {
      const before = await files(state.root);
      expect(cli(state, ["status", "--apply"]).exitCode).not.toBe(0);
      expect(await files(state.root)).toEqual(before);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });

  test.each(["target", "profile", "artifact", "destination"])("returns unknown when %s changes after capture", async (kind) => {
    const state = await fixture();
    try {
      const selected = state[kind as "target" | "profile" | "artifact" | "destination"];
      let captures = 0;
      const paths = { ...resolveRuntimePaths(), runtimeHome: state.runtime, installedTargetsDir: join(state.runtime, "targets") };
      const result = await observeDeploymentStatus(paths, async (path, allowMissing) => {
        if (path === selected && ++captures === 2) await Bun.write(path, Buffer.concat([await readFile(path), Buffer.from("\nchanged\n")]));
        return snapshotRegular(path, allowMissing);
      });
      expect(result.targets[0]?.syncState).toBe("unknown");
      expect(result.targets[0]?.warnings.join(" ")).toContain("changed during");
    } finally { await rm(state.root, { recursive: true, force: true }); }
  });
});
