import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENTS_SYSTEM, END, FOREIGN, INTERIOR, LEGACY, LEGACY_WITH_UNMANAGED, START, ok, sha256, withCli } from "./legacy-gentlesmith-fixture";

describe("gentlesmith adopt on legacy Gentlesmith output", () => {
  test("(a) adopts the region in place: apply leaves the file byte-identical, undo returns the original", () =>
    withCli(LEGACY, {}, async s => {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      expect(adopted.conflicts).toEqual([]);
      expect(adopted.adoption.source).toBe("gentlesmith-region");
      expect(adopted.adoption.interiorSha256).toBe(sha256(INTERIOR));
      expect(adopted.adoption.foreignRegions).toBe(3);
      expect(adopted.adoption.unmanaged).toEqual([]);
      expect(adopted.changes).toContainEqual(expect.objectContaining({ kind: "destination", action: "replace-block", bytes: "unchanged" }));
      expect(adopted.draft.artifacts.map((artifact: { fragment?: string }) => artifact.fragment)).toEqual(["persona/core", "rules/safety", "rules/commits"]);
      const receipts = await s.audits();
      expect(receipts).toHaveLength(1);
      const receipt = JSON.parse(await readFile(join(s.runtime, "audit", "ownership-overrides", receipts[0]!), "utf8"));
      expect(receipt).toEqual(expect.objectContaining({ operation: "own-region-source-read", regionSha256: sha256(INTERIOR),
        sourceSha256: sha256(LEGACY), previewHash: adopted.previewHash }));
      expect(await readFile(s.destination, "utf8")).toBe(LEGACY);

      const applied = ok(s.command(adopted.nextActionJson));
      expect(applied.status).toBe("applied");
      expect(sha256(await readFile(s.destination))).toBe(sha256(LEGACY));
      const again = ok(s.run(["v1", "preview", "--profile", adopted.draft.manifest, "--target", "claude", "--json"]));
      expect([again.conflicts, again.changes]).toEqual([[], []]);
      const status = ok(s.run(["status", "--json"])).targets.find((target: { name: string }) => target.name === "claude");
      expect(status.syncState).toBe("in-sync");

      const undo = ok(s.command(applied.undoPreviewAction));
      expect(ok(s.command(undo.nextActionJson)).status).toBe("undone");
      expect(sha256(await readFile(s.destination))).toBe(sha256(LEGACY));
    }));

  test("(b) the agents-system style keeps the interior and foreign bytes, rewrites only the marker lines, and undo restores it", () =>
    withCli(AGENTS_SYSTEM, {}, async s => {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      expect(adopted.conflicts).toEqual([]);
      expect(adopted.adoption.markersRewritten).toBe(true);
      expect(adopted.changes).toContainEqual(expect.objectContaining({ kind: "destination", action: "replace-block" }));
      const applied = ok(s.command(adopted.nextActionJson));
      expect(applied.status).toBe("applied");
      expect(await readFile(s.destination, "utf8")).toBe(`${START}\n${INTERIOR}${END}\n\n${FOREIGN}`);
      const undo = ok(s.command(applied.undoPreviewAction));
      expect(ok(s.command(undo.nextActionJson)).status).toBe("undone");
      expect(sha256(await readFile(s.destination))).toBe(sha256(AGENTS_SYSTEM));
    }));

  test("(d) unmanaged lines between regions are kept untouched and reported as a later step", () =>
    withCli(LEGACY_WITH_UNMANAGED, {}, async s => {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      expect(adopted.conflicts).toEqual([]);
      expect(adopted.adoption.unmanaged).toEqual([expect.objectContaining({ nonBlankLines: 4, position: "after-gentlesmith-region" })]);
      expect(adopted.laterSteps.join("\n")).toContain("4 unmanaged line(s)");
      const human = s.run(["adopt", "--target", "claude"]);
      expect(human.exitCode).toBe(0);
      expect(human.stdout.toString()).toContain("Later step:");
      ok(s.command(adopted.nextActionJson));
      expect(await readFile(s.destination, "utf8")).toBe(LEGACY_WITH_UNMANAGED);
      const check = ok(s.run(["guide", "--check", "--target", "claude", "--json"])).targets[0];
      expect(check.case).toBe("managed-in-sync");
    }));

  test.each([
    ["two Gentlesmith regions", `${START}\nA\n${END}\n${START}\nB\n${END}\n`, "more than one Gentlesmith region"],
    ["malformed markers", `${START}\nA\n${FOREIGN}`, "malformed managed-region markers"],
    ["a foreign-only file", FOREIGN, "no hand-written content to adopt"],
  ])("(e) refuses %s without writing anything", (_label, original, message) =>
    withCli(original, {}, async s => {
      const result = s.run(["adopt", "--target", "claude", "--json"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(message);
      expect(await readFile(s.destination, "utf8")).toBe(original);
      expect(await s.draftEntries()).toEqual([]);
      expect(await s.audits()).toEqual([]);
      expect(existsSync(join(s.runtime, "previews"))).toBe(false);
    }));

  test("(i) editing a section after adopt previews, applies, and both undos return the original bytes", () =>
    withCli(LEGACY, {}, async s => {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const wrap = ok(s.command(adopted.nextActionJson));
      const section = adopted.editThenPreview.sections.find((entry: { fragment?: string }) => entry.fragment === "rules/safety").path;
      await writeFile(section, `${await readFile(section, "utf8")}- Run tests before committing.\n\n`);
      const preview = ok(s.command(adopted.editThenPreview.commandJson));
      expect(preview.conflicts).toEqual([]);
      expect(preview.changes.map((change: { action: string }) => change.action)).toEqual(["replace-block"]);
      const edit = ok(s.command(preview.nextActionJson));
      expect(edit.status).toBe("applied");
      const edited = await readFile(s.destination, "utf8");
      expect(edited).toContain("- Run tests before committing.\n");
      expect(edited.endsWith(FOREIGN)).toBe(true);

      const undoEdit = ok(s.command(edit.undoPreviewAction));
      expect(ok(s.command(undoEdit.nextActionJson)).status).toBe("undone");
      expect(await readFile(s.destination, "utf8")).toBe(LEGACY);
      const undoWrap = ok(s.command(wrap.undoPreviewAction));
      expect(ok(s.command(undoWrap.nextActionJson)).status).toBe("undone");
      expect(sha256(await readFile(s.destination))).toBe(sha256(LEGACY));
    }));

  test.each([
    ["in sync", async (_destination: string) => {}, "in-sync"],
    ["drifted", async (destination: string) => {
      await writeFile(destination, (await readFile(destination, "utf8")).replace("Conventional commits only.", "Conventional commits."));
    }, "drifted"],
  ] as const)("refuses a target already managed by a registered Profile v1 binding (%s) without writing anything", (_label, mutate, state) =>
    withCli(LEGACY, {}, async s => {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      ok(s.command(adopted.nextActionJson));
      await mutate(s.destination);
      const status = ok(s.run(["status", "--json"])).targets.find((target: { name: string }) => target.name === "claude");
      expect(status.syncState).toBe(state);
      const before = { file: await readFile(s.destination, "utf8"), drafts: await s.draftEntries(), audits: await s.audits(),
        previews: await readdir(join(s.runtime, "previews", "profile-v1")) };
      const result = s.run(["adopt", "--target", "claude", "--json"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toContain(`already managed by a registered Profile v1 binding (${state})`);
      expect(result.stderr.toString()).toContain("gentlesmith status");
      expect(result.stderr.toString()).toContain("gentlesmith v1 preview --profile");
      expect({ file: await readFile(s.destination, "utf8"), drafts: await s.draftEntries(), audits: await s.audits(),
        previews: await readdir(join(s.runtime, "previews", "profile-v1")) }).toEqual(before);
    }));

  test("a failed audit receipt leaves no applicable preview and no draft", () =>
    withCli(LEGACY, {}, async s => {
      await mkdir(join(s.runtime, "audit"), { recursive: true });
      await writeFile(join(s.runtime, "audit", "ownership-overrides"), "not a directory");
      const result = s.run(["adopt", "--target", "claude", "--json"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toContain("audit receipt could not be written");
      const previews = join(s.runtime, "previews", "profile-v1");
      expect(existsSync(previews) ? await readdir(previews) : []).toEqual([]);
      expect(await s.draftEntries()).toEqual([]);
      expect(await readFile(s.destination, "utf8")).toBe(LEGACY);
    }));

  const TOP_LEVEL = ["mode", "target", "draft", "adoption", "changes", "conflicts", "previewHash", "previewPath",
    "nextAction", "nextActionJson", "editThenPreview", "laterSteps"];
  test.each([
    ["earlier Gentlesmith output", LEGACY, ["source", "adoptedBytes", "interiorSha256", "fileSha256", "regionStart", "regionEnd",
      "markerSyntax", "markersRewritten", "foreignRegions", "preservedBytes", "unmanaged", "auditReceipt"]],
    ["hand-written instructions", `# Hand-written\n\nKeep me.\n\n${FOREIGN}`, ["source", "adoptedBytes", "selectedBytes", "adoptedSha256",
      "selectedSha256", "preservedBytes"]],
  ])("keeps the adopt --json shape for %s", (_label, original, adoptionKeys) =>
    withCli(original, {}, async s => {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      expect(Object.keys(adopted)).toEqual(TOP_LEVEL);
      expect(Object.keys(adopted.adoption)).toEqual(adoptionKeys);
    }));

  test("a stale legacy adopt is refused after the region changes", () =>
    withCli(LEGACY, {}, async s => {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const changed = LEGACY.replace("Conventional commits only.", "Conventional commits.");
      await writeFile(s.destination, changed);
      const preview = ok(s.run(["v1", "preview", "--profile", adopted.draft.manifest, "--target", "claude", "--json"]));
      expect(preview.previewHash).toBeUndefined();
      expect(preview.conflicts.join("\n")).toContain("run gentlesmith adopt --target claude again");
      expect(await readFile(s.destination, "utf8")).toBe(changed);
    }));
});

describe("generated output stays refused as a generic import source", () => {
  test("(h) import of legacy output still requires the audited override", () =>
    withCli(`${LEGACY}\n## Hand notes\n\nKept outside every region.\n`, { install: false }, async s => {
      const result = s.run(["import", "--source", s.destination, "--out", join(s.root, "draft"), "--json"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("Refusing to import generated agent output");
      expect(result.stderr.toString()).toContain("--ownership-override");
      expect(existsSync(join(s.root, "draft"))).toBe(false);
      await writeFile(s.destination, LEGACY);
      const regionOnly = s.run(["import", "--source", s.destination, "--out", join(s.root, "draft"), "--json"]);
      expect(regionOnly.exitCode).not.toBe(0);
      expect(existsSync(join(s.root, "draft"))).toBe(false);
    }));
});
