import { describe, expect, test } from "bun:test";
import { link, mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");
const cli = join(repo, "bin", "distribute.ts");

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith-retired-writes-"));
  const home = join(root, "home");
  const runtime = join(root, "runtime");
  const target = join(runtime, "targets", "codex.yaml");
  const destination = join(root, "AGENTS.md");
  await mkdir(home);
  await mkdir(join(runtime, "targets"), { recursive: true });
  await Bun.write(target, [
    "agent: codex",
    "profile: jarvis",
    `destination: ${JSON.stringify(destination)}`,
    "mode: managed-block",
    "enabled: true",
    "",
  ].join("\n"));
  await Bun.write(destination, [
    "Keep this instruction.",
    "<!-- gentle-ai-overlay:gentlesmith -->",
    "Old managed content.",
    "<!-- /gentle-ai-overlay:gentlesmith -->",
    "",
  ].join("\n"));
  return { root, home, runtime, target, destination };
}

function run(state: Awaited<ReturnType<typeof fixture>>, args: string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", cli, ...args],
    cwd: repo,
    env: { ...process.env, HOME: state.home, GENTLESMITH_HOME: state.runtime },
    stdout: "pipe", stderr: "pipe",
  });
}

describe("public-beta target deployment surface", () => {
  test.each([
    ["sync --apply", ["sync", "--target", "codex", "--apply"]],
    ["apply --apply", ["apply", "surgical", "--target", "codex", "--apply"]],
    ["target set-profile", ["target", "set-profile", "codex", "surgical"]],
    ["target purge", ["target", "purge", "codex"]],
  ])("rejects %s before changing installed binding or destination", async (_name, args) => {
    const state = await fixture();
    try {
      const bindingBefore = await readFile(state.target);
      const destinationBefore = await readFile(state.destination);
      const result = run(state, args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("unsupported target deployment route");
      expect(await readFile(state.target)).toEqual(bindingBefore);
      expect(await readFile(state.destination)).toEqual(destinationBefore);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("keeps read-only sync and preview-linked/coach routes discoverable", async () => {
    const state = await fixture();
    try {
      const targetBefore = await readFile(state.target);
      const destinationBefore = await readFile(state.destination);
      const sync = run(state, ["sync", "--target", "codex"]);
      expect(sync.exitCode).toBe(0);
      expect(await readFile(state.target)).toEqual(targetBefore);
      expect(await readFile(state.destination)).toEqual(destinationBefore);

      const help = run(state, ["--help"]);
      expect(help.exitCode).toBe(0);
      const text = help.stdout.toString();
      expect(text).toContain("gentlesmith v1 preview");
      expect(text).toContain("gentlesmith v1 apply");
      expect(text).toContain("gentlesmith v1 recover");
      expect(text).toContain("gentlesmith coach migrate");
      expect(text).not.toContain("gentlesmith sync [--apply]");
      expect(text).not.toContain("gentlesmith apply <profile>");
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test.each([
    ["sync", ["sync", "--target", "codex"]],
    ["apply", ["apply", "surgical", "--target", "codex"]],
  ])("blocks %s preview writes that alias an installed destination", async (_command, args) => {
    for (const alias of ["exact", "symlink", "hardlink"] as const) {
      const state = await fixture();
      try {
        const preview = join(state.runtime, ".last-rendered", "codex.md");
        await mkdir(join(state.runtime, ".last-rendered"), { recursive: true });
        const destination = alias === "exact" ? preview : state.destination;
        if (alias === "exact") {
          await Bun.write(preview, await readFile(state.destination));
          await Bun.write(state.target, (await readFile(state.target, "utf8")).replace(state.destination, preview));
        } else if (alias === "symlink") {
          await symlink(destination, preview);
        } else {
          await link(destination, preview);
        }
        const bindingBefore = await readFile(state.target);
        const destinationBefore = await readFile(destination);
        const result = run(state, args);
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain(alias === "symlink" ? "final-symlink" : "preview destination collision");
        expect(await readFile(state.target)).toEqual(bindingBefore);
        expect(await readFile(destination)).toEqual(destinationBefore);
      } finally {
        await rm(state.root, { recursive: true, force: true });
      }
    }
  });

  test.each(["managed-block", "per-fragment"] as const)("blocks preview output overlapping an unselected %s target", async (mode) => {
    const state = await fixture();
    try {
      const previewDir = join(state.runtime, ".last-rendered");
      const preview = join(previewDir, "codex.md");
      await mkdir(previewDir, { recursive: true });
      await Bun.write(preview, "Existing preview witness.\n");
      await Bun.write(join(state.runtime, "targets", "other.yaml"), [
        "agent: cursor",
        "profile: jarvis",
        `destination: ${JSON.stringify(mode === "per-fragment" ? previewDir : preview)}`,
        `mode: ${mode}`,
        "enabled: false",
        "",
      ].join("\n"));
      const before = await readFile(preview);
      const result = run(state, ["sync", "--target", "codex"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("preview destination collision");
      expect(await readFile(preview)).toEqual(before);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("preserves metadata-only target lifecycle without touching destination", async () => {
    const state = await fixture();
    try {
      const destinationBefore = await readFile(state.destination);
      for (const args of [["target", "disable", "codex"], ["target", "enable", "codex"], ["target", "remove", "codex"], ["target", "add", "codex"]]) {
        const result = run(state, args);
        expect(result.exitCode).toBe(0);
        expect(await readFile(state.destination)).toEqual(destinationBefore);
      }
      expect(run(state, ["target", "list"]).stdout.toString()).toContain("codex");
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("Browse does not offer or call legacy apply actions", async () => {
    const browse = await readFile(join(repo, "bin", "browse.ts"), "utf8");
    expect(browse).not.toContain('value: "apply-profile"');
    expect(browse).not.toContain("Advanced: apply current bindings");
    expect(browse).not.toContain('runGentlesmith(["sync", "--apply"])');
    expect(browse).not.toContain('runGentlesmith(["apply", profileName, "--apply"])');
  });

  test.each(["per-fragment", "opencode-agent"] as const)("does not fall back to legacy %s deployment", async (mode) => {
    const state = await fixture();
    try {
      const destination = mode === "per-fragment" ? join(state.root, "rules") : join(state.root, "opencode.json");
      const witness = mode === "per-fragment" ? join(destination, "foreign.mdc") : destination;
      if (mode === "per-fragment") await mkdir(destination);
      await Bun.write(witness, mode === "per-fragment" ? "Foreign fragment.\n" : '{"agent":{"foreign":{}}}\n');
      await Bun.write(state.target, [
        `agent: ${mode === "per-fragment" ? "cursor" : "opencode"}`,
        "profile: jarvis",
        `destination: ${JSON.stringify(destination)}`,
        `mode: ${mode}`,
        "enabled: true",
        "",
      ].join("\n"));
      const bindingBefore = await readFile(state.target);
      const witnessBefore = await readFile(witness);
      for (const args of [["sync", "--target", "codex", "--apply"], ["apply", "surgical", "--target", "codex", "--apply"], ["target", "purge", "codex"]]) {
        const result = run(state, args);
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain("unsupported target deployment route");
        expect(await readFile(state.target)).toEqual(bindingBefore);
        expect(await readFile(witness)).toEqual(witnessBefore);
      }
      const unsupported = run(state, ["v1", "preview", "--profile", join(repo, "tests", "fixtures", "profile-v1", "basic", "gentlesmith.profile.yaml"), "--target", "codex"]);
      expect(unsupported.exitCode).toBe(1);
      expect(unsupported.stderr.toString()).toContain(`does not support target mode ${mode}`);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  });

  test("generated command guidance does not recommend retired target writes", async () => {
    const generatedGuidance = [
      "bin/add.ts", "bin/forge.ts", "bin/patch.ts", "bin/workbench.ts",
      "src/application/coach-cleanup.ts", "src/application/modularize-agents.ts",
    ];
    for (const path of generatedGuidance) {
      const source = await readFile(join(repo, path), "utf8");
      expect(source).not.toContain("gentlesmith sync --apply");
      expect(source).not.toContain("gentlesmith target set-profile");
      expect(source).not.toMatch(/gentlesmith apply [^`\n]*--apply/);
    }
  });
});
