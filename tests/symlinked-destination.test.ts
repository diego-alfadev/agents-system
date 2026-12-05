import { describe, expect, test } from "bun:test";
import { link, lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ok, withCli } from "./legacy-gentlesmith-fixture";

const HAND_WRITTEN = "# Personal rules\n\nBe direct.\n";
const OTHER = "# Other rules\n\nSomething else.\n";

/** ~/.claude/CLAUDE.md -> ../dotfiles/claude/CLAUDE.md, the way dotfile managers lay it out. */
async function linked(s: { home: string; destination: string }, bytes = HAND_WRITTEN) {
  const real = join(s.home, "dotfiles", "claude", "CLAUDE.md");
  await mkdir(join(s.home, "dotfiles", "claude"), { recursive: true });
  await writeFile(real, bytes);
  await rm(s.destination, { force: true });
  await symlink("../dotfiles/claude/CLAUDE.md", s.destination);
  return real;
}

async function expectLink(path: string, target: string) {
  expect((await lstat(path)).isSymbolicLink()).toBe(true);
  expect(await readlink(path)).toBe(target);
}

function fails(result: { exitCode: number; stdout?: Uint8Array; stderr?: Uint8Array }): string {
  expect(result.exitCode).not.toBe(0);
  return `${Buffer.from(result.stdout ?? []).toString()}${Buffer.from(result.stderr ?? []).toString()}`;
}

describe("symlinked Profile v1 destination", () => {
  test("adopt, apply and undo write the resolved file and keep the link", () =>
    withCli(null, {}, async s => {
      const real = await linked(s);
      const check = ok(s.run(["guide", "--check", "--target", "claude", "--json"])).targets[0];
      expect(check.case).toBe("hand-written");
      expect(check.reason).toContain(`symbolic link to ${real}`);

      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      expect(adopted.conflicts).toEqual([]);
      const applied = ok(s.command(adopted.nextActionJson));
      expect(applied.status).toBe("applied");
      await expectLink(s.destination, "../dotfiles/claude/CLAUDE.md");
      const written = await readFile(real, "utf8");
      expect(written).toContain("<!-- gentle-ai-overlay:gentlesmith -->");
      expect(written).toContain("Be direct.");

      const undo = ok(s.command(applied.undoPreviewAction));
      expect(ok(s.command(undo.nextActionJson)).status).toBe("undone");
      await expectLink(s.destination, "../dotfiles/claude/CLAUDE.md");
      expect(await readFile(real, "utf8")).toBe(HAND_WRITTEN);
    }));

  test("a link retargeted between preview and apply is refused and nothing is written", () =>
    withCli(null, {}, async s => {
      const real = await linked(s);
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const other = join(s.home, "dotfiles", "claude", "OTHER.md");
      await writeFile(other, OTHER);
      await rm(s.destination);
      await symlink("../dotfiles/claude/OTHER.md", s.destination);
      const output = fails(s.command(adopted.nextActionJson));
      expect(output).toContain(`destination link ${s.destination}`);
      expect(output).toContain("OTHER.md");
      expect(await readFile(real, "utf8")).toBe(HAND_WRITTEN);
      expect(await readFile(other, "utf8")).toBe(OTHER);
      await expectLink(s.destination, "../dotfiles/claude/OTHER.md");
    }));

  test("undo is refused when the link was retargeted after apply", () =>
    withCli(null, {}, async s => {
      await linked(s);
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const applied = ok(s.command(adopted.nextActionJson));
      const other = join(s.home, "dotfiles", "claude", "OTHER.md");
      await writeFile(other, OTHER);
      await rm(s.destination);
      await symlink("../dotfiles/claude/OTHER.md", s.destination);
      expect(fails(s.command(applied.undoPreviewAction))).toContain(`destination link ${s.destination}`);
      expect(await readFile(other, "utf8")).toBe(OTHER);
    }));

  test("dangling, hard-linked and out-of-home links keep refusing with precise reasons", () =>
    withCli(null, {}, async s => {
      await rm(s.destination, { force: true });
      await symlink("../dotfiles/missing.md", s.destination);
      const dangling = ok(s.run(["guide", "--check", "--target", "claude", "--json"])).targets[0];
      expect([dangling.case, dangling.reason]).toEqual(["refused", expect.stringContaining("does not exist")]);
      expect(fails(s.run(["adopt", "--target", "claude", "--json"]))).toContain("does not exist");

      const real = await linked(s);
      await link(real, join(s.home, "dotfiles", "claude", "SECOND.md"));
      const hard = ok(s.run(["guide", "--check", "--target", "claude", "--json"])).targets[0];
      expect([hard.case, hard.reason]).toEqual(["refused", expect.stringContaining("hard link")]);
      expect(fails(s.run(["adopt", "--target", "claude", "--json"]))).toContain("hard link");

      const outside = join(s.root, "outside.md");
      await writeFile(outside, HAND_WRITTEN);
      await rm(s.destination);
      await symlink(outside, s.destination);
      const escaped = ok(s.run(["guide", "--check", "--target", "claude", "--json"])).targets[0];
      expect([escaped.case, escaped.reason]).toEqual(["refused", expect.stringContaining("outside your home directory")]);
      expect(fails(s.run(["adopt", "--target", "claude", "--json"]))).toContain("outside your home directory");
      expect(await readFile(outside, "utf8")).toBe(HAND_WRITTEN);
    }));
});
