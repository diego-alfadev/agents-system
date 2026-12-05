import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parse } from "yaml";

const repo = resolve(import.meta.dir, "..");
const skill = join(repo, "skills/gentlesmith");
const assets = ["skills/gentlesmith/SKILL.md", "skills/gentlesmith/references/cli-workflows.md"];

describe("portable Gentlesmith agent-entry asset", () => {
  test("has valid discoverable metadata without relying on client-specific settings", async () => {
    const raw = await readFile(join(skill, "SKILL.md"), "utf8");
    const frontmatter = /^---\n([\s\S]+?)\n---\n/.exec(raw);
    expect(frontmatter).not.toBeNull();
    const data = parse(frontmatter![1]);
    expect(data.name).toBe("gentlesmith");
    expect(data.description).toBeString();
    expect(data.description.length).toBeGreaterThan(0);
    expect(data.description.length).toBeLessThanOrEqual(250);
    expect(data.license).toBe("MIT");
    expect(data.metadata.author).toBeString();
    expect(data.metadata.version).toBeString();
    expect(data["allowed-tools"]).toBeUndefined();
  });

  test("resolves every supporting reference inside the portable skill bundle", async () => {
    const pending = [join(skill, "SKILL.md")], seen = new Set<string>();
    while (pending.length) {
      const path = await realpath(pending.pop()!);
      if (seen.has(path)) continue;
      seen.add(path);
      const content = await readFile(path, "utf8");
      for (const match of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const target = match[1].split("#")[0];
        if (!target) continue;
        const destination = await realpath(resolve(dirname(path), target));
        const local = relative(await realpath(skill), destination);
        expect(local.startsWith("..")).toBe(false);
        expect(local.startsWith("/")).toBe(false);
        pending.push(destination);
      }
    }
    expect([...seen].map(path => relative(repo, path)).sort()).toEqual(assets.slice().sort());
  });

  test("packages the complete skill by exact file names, not an arbitrary skill root", async () => {
    const pkg = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
    expect(pkg.files.filter((path: string) => path.startsWith("skills/"))).toEqual(assets);
    for (const path of assets) expect((await readFile(join(repo, path))).length).toBeGreaterThan(0);
  });

  test("routes agents through printed commands, never bare v1 probes, and covers changing adopted content", async () => {
    const [entry, reference] = await Promise.all(assets.map(path => readFile(join(repo, path), "utf8")));
    for (const text of [entry, reference]) {
      expect(text).not.toMatch(/`GS v1 (preview|apply|undo)`/);
      expect(text).toContain("editThenPreview");
    }
    for (const text of [entry, reference]) expect(text.toLowerCase()).toContain("never run bare `v1 preview`, `v1 apply` or `v1 undo`");
  });

  test.each(["preview", "apply", "undo"])("a mistaken bare v1 %s rejects missing arguments without bootstrap", async operation => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-skill-probe-")));
    const home = join(root, "home"), runtime = join(root, "absent-runtime");
    await mkdir(home);
    try {
      const result = Bun.spawnSync({
        cmd: [process.execPath, "run", join(repo, "bin/distribute.ts"), "v1", operation],
        cwd: root, env: { HOME: home, GENTLESMITH_HOME: runtime, PATH: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "" },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toContain(operation === "apply"
        ? "Profile v1 apply requires explicit --apply and does not accept --force."
        : `Usage: gentlesmith v1 ${operation}`);
      expect(existsSync(runtime)).toBe(false);
      expect(await readdir(home)).toEqual([]);
      expect(await readdir(root)).toEqual(["home"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
