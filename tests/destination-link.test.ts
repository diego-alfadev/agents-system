import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDestinationLink } from "../src/adapters/destination-link";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function sandbox() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-destination-link-")));
  roots.push(root);
  const home = join(root, "home");
  await mkdir(home);
  return { root, home };
}

test("follows a parent step after a directory symlink the way the filesystem does", async () => {
  const { home } = await sandbox();
  await mkdir(join(home, "dotfiles", "agent", "nested"), { recursive: true });
  await writeFile(join(home, "dotfiles", "agent", "rules.md"), "physical\n");
  await writeFile(join(home, "rules.md"), "lexical\n");
  await symlink(join(home, "dotfiles", "agent", "nested"), join(home, "linked-dir"));
  await symlink("linked-dir/../rules.md", join(home, "AGENTS.md"));

  const link = await resolveDestinationLink(join(home, "AGENTS.md"), home);
  expect(link?.resolved).toBe(join(home, "dotfiles", "agent", "rules.md"));
});

test("refuses an intermediate directory hop that leaves the home directory", async () => {
  const { root, home } = await sandbox();
  await mkdir(join(home, "real"), { recursive: true });
  await writeFile(join(home, "real", "rules.md"), "rules\n");
  await mkdir(join(root, "outside"));
  await symlink(join(root, "outside"), join(home, "hop"));
  await symlink(join(home, "real"), join(root, "outside", "back"));
  await symlink("hop/back/rules.md", join(home, "AGENTS.md"));

  await expect(resolveDestinationLink(join(home, "AGENTS.md"), home)).rejects.toMatchObject({ code: "outside-home" });
});
