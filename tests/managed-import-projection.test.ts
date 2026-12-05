import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { catalogAgentsMarkdown } from "../src/importers/agents-cataloger";
import { scanAgentSetup } from "../src/application/scan-setup";

const repo = join(import.meta.dir, "..");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(content: string) {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith-managed-import-"));
  roots.push(root);
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  const source = join(cwd, "AGENTS.md");
  const out = join(root, "profile");
  await mkdir(cwd);
  await mkdir(home);
  await writeFile(source, content);
  await chmod(source, 0o640);
  const run = (args: string[]) => Bun.spawnSync([
    process.execPath, join(repo, "bin/distribute.ts"), ...args,
  ], {
    cwd,
    env: { ...process.env, HOME: home, GENTLESMITH_HOME: join(root, "runtime"), NO_COLOR: "1" },
    stdout: "pipe", stderr: "pipe",
  });
  return { root, home, cwd, source, out, run };
}

const blocks = [
  "<!-- gentle-ai:persona -->\n## Persona\nMANAGED_GENTLE\n<!-- /gentle-ai:persona -->",
  "<!-- BEGIN:SYNAPTIC -->\n## Rules\nMANAGED_SYNAPTIC\n<!-- END:SYNAPTIC -->",
  "<!-- gentle-ai-overlay:gentlesmith -->\n## Rules\nMANAGED_SMITH\n<!-- /gentle-ai-overlay:gentlesmith -->",
];

describe("managed import projection", () => {
  test("excludes every recognized owner and reports exclusions without absorbing unknown markers", () => {
    const source = `## Rules\nHuman before.\n${blocks.join("\n")}\nHuman after.\n<!-- other:custom -->\nKeep unknown content.\n<!-- /other:custom -->\n`;
    const catalog = catalogAgentsMarkdown(source);
    expect(catalog.artifacts.map(({ frontmatter }) => frontmatter.name)).toEqual(["rules"]);
    const body = catalog.artifacts[0]!.body;
    expect(body).toContain("Human before.");
    expect(body).toContain("Human after.");
    expect(body).toContain("<!-- other:custom -->\nKeep unknown content.\n<!-- /other:custom -->");
    expect(body).not.toContain("MANAGED_");
    expect(catalog.skipped.map(({ title }) => title)).toEqual([
      "gentle-ai:persona", "synaptic:document", "gentlesmith:document",
    ]);
    expect(catalog.warnings).toHaveLength(3);
  });

  test("does not turn foreign-only content into portable artifacts", () => {
    const catalog = catalogAgentsMarkdown(blocks.slice(0, 2).join("\n"));
    expect(catalog.artifacts).toEqual([]);
    expect(catalog.skipped).toHaveLength(2);
    expect(catalog.warnings).toHaveLength(2);
  });

  test("scan retains malformed candidates without recommending them and recommends human remainders", async () => {
    const f = await fixture("## Rules\nProject rules.\n");
    const personal = join(f.home, ".claude", "CLAUDE.md");
    await mkdir(join(f.home, ".claude"), { recursive: true });
    for (const [content, classification, recommended] of [
      ["## Rules\nPersonal rules.\n", "unmanaged", true],
      [`## Rules\nPersonal rules.\n${blocks[0]}\n`, "mixed-safe", true],
      [`${blocks[0]}\n`, "foreign-only", false],
      ["## Rules\nPersonal rules.\n<!-- gentle-ai:persona -->\nUnclosed.\n", "malformed", false],
    ] as const) {
      await writeFile(personal, content);
      const scan = await scanAgentSetup({ cwd: f.cwd, homeDir: f.home });
      const candidate = scan.candidates.find(({ path }) => path === personal)!;
      expect(candidate.managedClassification).toBe(classification);
      expect(candidate.recommended).toBe(recommended);
      if (!recommended) expect(candidate.sections.import).toBe(0);
      if (classification === "malformed") expect(candidate.notes.join(" ")).toContain("unclosed-region");
      expect(await readFile(personal, "utf8")).toBe(content);
    }
  });

  test("CLI assimilation writes only the human projection and leaves source bytes and mode intact", async () => {
    const source = `## Rules\nHuman before.\n${blocks.join("\n")}\nHuman after.\n`;
    const f = await fixture(source);
    const result = f.run(["v1", "assimilate", "--source", f.source, "--out", f.out, "--name", "portable", "--json"]);
    expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
    const summary = JSON.parse(result.stdout.toString());
    expect(summary.artifacts).toHaveLength(1);
    expect(summary.skipped).toHaveLength(3);
    const artifact = await readFile(join(f.out, summary.artifacts[0].ref), "utf8");
    expect(artifact).toContain("Human before.");
    expect(artifact).toContain("Human after.");
    expect(artifact).not.toContain("MANAGED_");
    expect(await readFile(f.source, "utf8")).toBe(source);
    expect((await lstat(f.source)).mode & 0o777).toBe(0o640);
  });

  test("CLI rejects malformed sources even with force before creating a draft", async () => {
    const source = "## Rules\nHuman.\n<!-- gentle-ai:persona -->\nUnclosed.\n";
    const f = await fixture(source);
    for (const args of [
      ["import", "portable", "--force"],
      ["v1", "assimilate"],
    ]) {
      const result = f.run([...args, "--source", f.source, "--out", f.out]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("malformed managed regions");
      expect(await readdir(f.root)).toEqual(["home", "workspace"]);
      expect(await readFile(f.source, "utf8")).toBe(source);
      expect((await lstat(f.source)).mode & 0o777).toBe(0o640);
    }
  });
});
