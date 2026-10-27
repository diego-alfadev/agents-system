import { afterEach, describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  commitModularizedAgentsProfile,
  planModularizeAgentsProfile,
} from "../src/application/modularize-agents";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; source: string; outDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith-import-plan-"));
  roots.push(root);
  const source = join(root, "AGENTS.md");
  await writeFile(source, "# Persona\n\nBe precise.\n\n## Rules\n\n- Verify first.\n");
  return { root, source, outDir: join(root, "profile") };
}

const missing = async (path: string): Promise<boolean> =>
  access(path).then(() => false, () => true);

describe("ownership-aware import planning", () => {
  test("plans source and exact output claims without writing", async () => {
    const { source, outDir } = await fixture();
    const plan = await planModularizeAgentsProfile({
      sourcePath: source, outDir, profileName: "portable",
    });

    expect(await missing(outDir)).toBe(true);
    expect(plan.writePlan.source?.path).toBe(source);
    expect(plan.writePlan.source?.sha256).toHaveLength(64);
    expect(plan.writePlan.writes.map(({ claim }) => claim.mode)).toEqual([
      "whole-file", "whole-file", "whole-file",
    ]);
    expect(plan.writePlan.writes.every(({ claim }) => claim.ownerId === "gentlesmith")).toBe(true);
    expect(plan.result.wroteFiles).toBe(false);
  });

  test("commits every planned file create-only", async () => {
    const { source, outDir } = await fixture();
    const plan = await planModularizeAgentsProfile({
      sourcePath: source, outDir, profileName: "portable",
    });
    const result = await commitModularizedAgentsProfile(plan);

    expect(result.wroteFiles).toBe(true);
    expect(await readFile(join(outDir, "gentlesmith.profile.yaml"), "utf8")).toContain("name: portable");
    await expect(commitModularizedAgentsProfile(plan)).rejects.toThrow("Refusing to overwrite");
  });

  test("source drift blocks before creating the output root", async () => {
    const { source, outDir } = await fixture();
    const plan = await planModularizeAgentsProfile({ sourcePath: source, outDir });
    await writeFile(source, "# Changed\n\nNew source.\n");

    await expect(commitModularizedAgentsProfile(plan)).rejects.toThrow("Import source changed");
    expect(await missing(outDir)).toBe(true);
  });

  test("a late output conflict blocks before any sibling write", async () => {
    const { source, outDir } = await fixture();
    const plan = await planModularizeAgentsProfile({ sourcePath: source, outDir });
    const late = plan.writePlan.writes.at(-1)!;
    await mkdir(join(late.path, ".."), { recursive: true });
    await writeFile(late.path, "foreign");

    await expect(commitModularizedAgentsProfile(plan)).rejects.toThrow("Refusing to overwrite");
    expect(await missing(plan.writePlan.writes[0]!.path)).toBe(true);
    expect(await readFile(late.path, "utf8")).toBe("foreign");
  });

  test("changed planned output blocks before creating any output", async () => {
    const { source, outDir } = await fixture();
    const originalSource = await readFile(source, "utf8");
    const plan = await planModularizeAgentsProfile({ sourcePath: source, outDir });
    plan.writePlan.writes.at(-1)!.content += "\nChanged after planning.\n";

    await expect(commitModularizedAgentsProfile(plan)).rejects.toThrow("Import plan content changed");
    expect(await missing(outDir)).toBe(true);
    expect(await readFile(source, "utf8")).toBe(originalSource);
    expect(plan.result.wroteFiles).toBe(false);
  });

  test("commit uses validated output values across asynchronous checks", async () => {
    const { source, outDir } = await fixture();
    const plan = await planModularizeAgentsProfile({ sourcePath: source, outDir });
    const last = plan.writePlan.writes.at(-1)!;
    const expectedContent = last.content;

    const committing = commitModularizedAgentsProfile(plan);
    last.content += "\nChanged while committing.\n";
    const result = await committing;

    expect(result.wroteFiles).toBe(true);
    expect(await readFile(last.path, "utf8")).toBe(expectedContent);
  });
});
