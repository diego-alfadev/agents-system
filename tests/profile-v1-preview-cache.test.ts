import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { persistProfileV1Preview, type ProfileV1Intent } from "../src/application/profile-v1-transaction";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await chmod(join(root, "previews", "profile-v1"), 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("accepts a matching cached preview without allocating a new file", async () => {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith-preview-cache-"));
  roots.push(root);
  const intent: ProfileV1Intent = {
    target: "codex", destination: "/tmp/AGENTS.md", finalContent: "final\n", binding: "binding", authorityHash: "authority",
  };
  const path = await persistProfileV1Preview(root, [], intent);
  const recorded = await readFile(path);
  await chmod(dirname(path), 0o500);

  expect(await persistProfileV1Preview(root, [], intent)).toBe(path);
  expect(await readFile(path)).toEqual(recorded);
});
