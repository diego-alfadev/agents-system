import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renderManagedMarkdown } from "../src/adapters/markdown-managed-block";
import { createTargetDefinition } from "../src/application/target-registration";
import { AdoptionRefusal, buildAdoptionDraft, planAdoptionSpan, removeAdoptionDraft, writeAdoptionDraft } from "../src/application/adopt-existing";
import { containsGentleAiMarkerLiteral } from "../src/domain/managed-regions";
import { loadProfileManifest, parseProfileManifest } from "../src/domain/profile";
import { buildResourceGraph } from "../src/domain/resource-graph";

const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

const HAND_WRITTEN = [
  "# Personal instructions",
  "",
  "Preamble paragraph that sits before any section.",
  "",
  "## Tone",
  "",
  "Be direct.  Keep two spaces here.",
  "",
  "## Safety",
  "",
  "- Ask before deleting.",
  "",
  "```md",
  "## Not a heading inside a fence",
  "```",
  "",
  "## Commits",
  "",
  "Conventional commits only.",
  "",
  "Trailing text with no heading",
].join("\n");

const FOREIGN = [
  "<!-- gentle-ai:agent-routing -->",
  "Routing body",
  "<!-- gentle-ai:remote-authorization -->",
  "Remote body",
  "<!-- /gentle-ai:remote-authorization -->",
  "<!-- /gentle-ai:agent-routing -->",
  "",
  "<!-- gentle-ai:engram-protocol -->",
  "Memory body",
  "<!-- /gentle-ai:engram-protocol -->",
  "",
].join("\n");

function refusal(source: string): string {
  try { planAdoptionSpan(Buffer.from(source)); }
  catch (error) {
    expect(error).toBeInstanceOf(AdoptionRefusal);
    return (error as AdoptionRefusal).code;
  }
  throw new Error("expected adoption refusal");
}

describe("adoption span planning", () => {
  test.each([["with", `${HAND_WRITTEN}\n`], ["without", HAND_WRITTEN]])(
    "adopts the whole unmanaged file %s a trailing newline", (_label, source) => {
      const span = planAdoptionSpan(Buffer.from(source));
      expect(span.deleteEnd).toBe(Buffer.byteLength(source));
      expect(span.adopted.toString()).toBe(source);
      expect(span.remainder.byteLength).toBe(0);
      expect(span.adoptedSha256).toBe(sha256(source));
      expect(span.selectedSha256).toBe(sha256(source));
    });

  test("adopts only the prefix before well-formed foreign regions and keeps one separator outside", () => {
    const prefix = `${HAND_WRITTEN}\n\n`;
    const span = planAdoptionSpan(Buffer.from(prefix + FOREIGN));
    expect(span.deleteEnd).toBe(Buffer.byteLength(prefix));
    expect(span.adopted.toString()).toBe(`${HAND_WRITTEN}\n`);
    expect(span.remainder.toString()).toBe(FOREIGN);
    expect(span.selectedSha256).toBe(sha256(prefix));
  });

  test("moves a CRLF blank-line separator outside the adopted block", () => {
    const prefix = "Hand rules.\r\n\r\n";
    const span = planAdoptionSpan(Buffer.from(prefix + FOREIGN));
    expect(span.deleteEnd).toBe(Buffer.byteLength(prefix));
    expect(span.adopted.toString()).toBe("Hand rules.\r\n");
    expect(span.selectedSha256).toBe(sha256(prefix));
  });

  test.each([
    ["split unmanaged content", `Intro\n\n${FOREIGN}\nHand-written tail\n`, "split-unmanaged"],
    ["an existing Gentlesmith region", "<!-- gentle-ai-overlay:gentlesmith -->\nx\n<!-- /gentle-ai-overlay:gentlesmith -->\nmore\n", "gentlesmith-region-present"],
    ["an empty file", "", "empty"],
    ["a whitespace-only file", " \n\n\t\n", "empty"],
    ["malformed gentle-ai markers", "Intro\n<!-- gentle-ai:persona -->\nno close\n", "malformed-markers"],
    ["a literal gentle-ai marker in prose", "Mention `<!-- gentle-ai:persona` in prose.\n", "foreign-marker-literal"],
    ["foreign regions with nothing unmanaged before them", `\n${FOREIGN}`, "nothing-unmanaged"],
  ])("refuses %s", (_label, source, code) => {
    expect(refusal(source)).toBe(code);
  });
});

describe("adoption draft", () => {
  test("writes one artifact per H2 plus the preamble and renders them back byte for byte", async () => {
    const root = await mkdtemp(join(tmpdir(), "adopt-draft-"));
    try {
      const adopted = Buffer.from(`${HAND_WRITTEN}\n`);
      const draft = buildAdoptionDraft({ adopted, profileName: "adopted-claude", targetName: "claude" });
      expect(draft.artifacts.map(({ heading }) => heading)).toEqual([undefined, "Tone", "Safety", "Commits"]);
      const { manifestPath } = await writeAdoptionDraft(join(root, "draft"), draft);
      const raw = await readFile(manifestPath, "utf8");
      const manifest = parseProfileManifest(raw, manifestPath);
      expect(manifest.schemaVersion).toBe(1);
      expect(manifest.artifacts).toHaveLength(4);
      expect(manifest.adoption).toEqual({ render: "verbatim", sourceSha256: sha256(adopted) });
      expect((await loadProfileManifest(manifestPath)).adoption?.render).toBe("verbatim");

      const graph = await buildResourceGraph(manifest, { baseDir: dirname(manifestPath) });
      const preamble = graph.nodes[0]!;
      expect(preamble.rawBody).toBe("# Personal instructions\n\nPreamble paragraph that sits before any section.\n\n");
      expect(graph.nodes[2]!.rawBody.startsWith("## Safety\n")).toBe(true);
      expect(graph.nodes[2]!.rawBody).toContain("## Not a heading inside a fence");
      const rendered = renderManagedMarkdown({ graph, targetName: "claude" }).content;
      expect(Buffer.from(rendered).equals(adopted)).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("omits the preamble artifact when the span starts with an H2", () => {
    const draft = buildAdoptionDraft({ adopted: Buffer.from("## Only\n\nBody"), profileName: "p", targetName: "claude" });
    expect(draft.artifacts.map(({ heading }) => heading)).toEqual(["Only"]);
  });

  test("reuses an existing draft only when it holds exactly the bytes adopt would write", async () => {
    const root = await mkdtemp(join(tmpdir(), "adopt-draft-"));
    try {
      const dir = join(root, "draft");
      const draft = buildAdoptionDraft({ adopted: Buffer.from("Text\n\n## Two\n\nBody\n"), profileName: "p", targetName: "claude" });
      expect(await writeAdoptionDraft(dir, draft)).toEqual({ manifestPath: join(dir, "gentlesmith.profile.yaml"), reused: false });
      expect(await writeAdoptionDraft(dir, draft)).toEqual({ manifestPath: join(dir, "gentlesmith.profile.yaml"), reused: true });

      const otherTarget = buildAdoptionDraft({ adopted: Buffer.from("Text\n\n## Two\n\nBody\n"), profileName: "p", targetName: "codex" });
      await expect(writeAdoptionDraft(dir, otherTarget)).rejects.toThrow("already exists");
      const otherBytes = buildAdoptionDraft({ adopted: Buffer.from("Text\n\n## Two\n\nOther\n"), profileName: "p", targetName: "claude" });
      await expect(writeAdoptionDraft(dir, otherBytes)).rejects.toThrow("already exists");

      const section = join(dir, draft.files[1]!.ref);
      const original = await readFile(section);
      await writeFile(section, `${original}\nUser edit\n`);
      await expect(writeAdoptionDraft(dir, draft)).rejects.toThrow("already exists");
      expect(await readFile(section, "utf8")).toBe(`${original}\nUser edit\n`);
      await writeFile(section, original);
      await writeFile(join(dir, "sections", "99-extra.md"), "extra");
      await expect(writeAdoptionDraft(dir, draft)).rejects.toThrow("already exists");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("leaves no partial draft directory when a write fails midway", async () => {
    const root = await mkdtemp(join(tmpdir(), "adopt-draft-"));
    try {
      const draft = buildAdoptionDraft({ adopted: Buffer.from("Text\n\n## Two\n\nBody\n"), profileName: "p", targetName: "claude" });
      draft.files[1]!.ref = "sections/missing-subdir/02-two.md";
      await expect(writeAdoptionDraft(join(root, "new", "parents", "draft"), draft)).rejects.toThrow("ENOENT");
      expect(await readdir(root)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("removing a refused draft also removes the parents this run created", async () => {
    const root = await mkdtemp(join(tmpdir(), "adopt-draft-"));
    try {
      await mkdir(join(root, "kept"));
      const draft = buildAdoptionDraft({ adopted: Buffer.from("Safe\n"), profileName: "p", targetName: "claude" });
      const outDir = join(root, "kept", "new", "draft");
      const written = await writeAdoptionDraft(outDir, draft);
      await removeAdoptionDraft(outDir, written.createdParent);
      expect(await readdir(root)).toEqual(["kept"]);
      expect(await readdir(join(root, "kept"))).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("bounds section filenames for very long headings", () => {
    const draft = buildAdoptionDraft({ adopted: Buffer.from(`## ${"word ".repeat(60)}\n\nBody\n`), profileName: "p", targetName: "claude" });
    for (const { ref } of draft.files) expect(Buffer.byteLength(ref.split("/").pop()!)).toBeLessThanOrEqual(100);
  });

  test("the verbatim renderer rejects gentle-ai marker literals instead of emitting them", async () => {
    const root = await mkdtemp(join(tmpdir(), "adopt-draft-"));
    try {
      const draft = buildAdoptionDraft({ adopted: Buffer.from("Safe\n"), profileName: "p", targetName: "claude" });
      const { manifestPath } = await writeAdoptionDraft(join(root, "draft"), draft);
      const graph = await buildResourceGraph(await loadProfileManifest(manifestPath), { baseDir: dirname(manifestPath) });
      graph.nodes[0]!.rawBody = "Mention <!-- /gentle-ai:persona here\n";
      expect(() => renderManagedMarkdown({ graph, targetName: "claude" })).toThrow("gentle-ai marker literal");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test.each([
    ["<!-- gentle-ai:persona", true], ["x <!-- /gentle-ai:persona -->", true],
    ["<!-- gentle-ai-overlay:gentlesmith -->", false], ["gentle-ai: prose", false],
  ])("containsGentleAiMarkerLiteral(%p) is %p", (text, expected) => {
    expect(containsGentleAiMarkerLiteral(text)).toBe(expected);
  });

  test("parseProfileManifest rejects a malformed adoption block", () => {
    expect(() => parseProfileManifest("schemaVersion: 1\nname: x\nartifacts: []\nadoption:\n  render: loose\n  sourceSha256: abc\n"))
      .toThrow("adoption");
  });
});

const repo = join(import.meta.dir, "..");
const START = "<!-- gentle-ai-overlay:gentlesmith -->";
const END = "<!-- /gentle-ai-overlay:gentlesmith -->";

async function cli(destinationBytes: string | null, options: { install?: boolean; unsupportedGentleAi?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "adopt-cli-")));
  const runtime = join(root, "runtime"), home = join(root, "home"), pathDir = join(root, "path");
  const destination = join(home, ".claude", "CLAUDE.md");
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(pathDir);
  await mkdir(join(runtime, "targets"), { recursive: true });
  if (destinationBytes !== null) await writeFile(destination, destinationBytes);
  if (options.install !== false) {
    await createTargetDefinition(runtime, "claude", Buffer.from([
      "agent: claude", "profile: existing-profile", `destination: ${JSON.stringify(destination)}`,
      "mode: prepend", "enabled: true", "",
    ].join("\n")));
  }
  if (options.unsupportedGentleAi) {
    // Synthetic launcher for an unverified release; executing it would leave a sentinel.
    const binary = join(root, "Cellar", "gentle-ai", "9.9.9", "bin", "gentle-ai");
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, `#!/bin/sh\nprintf executed > ${JSON.stringify(join(root, "executed"))}\n`);
    await chmod(binary, 0o755);
    await writeFile(join(root, "Cellar", "gentle-ai", "9.9.9", "INSTALL_RECEIPT.json"), JSON.stringify({
      source: { tap: "gentleman-programming/tap", spec: "stable", versions: { stable: "9.9.9" } } }));
    await mkdir(join(home, ".gentle-ai"), { recursive: true });
    await writeFile(join(home, ".gentle-ai", "state.json"), JSON.stringify({ installed_binary_version: "9.9.9" }));
    await symlink(binary, join(pathDir, "gentle-ai"));
  }
  const env = { ...process.env, HOME: home, GENTLESMITH_HOME: runtime, PATH: pathDir, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  const run = (args: string[]) => Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), ...args],
    cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const command = (line: string) => run(line.replace(/^gentlesmith /, "").split(" ").map(arg => arg.replace(/^'|'$/g, "")));
  const draftEntries = async () => existsSync(join(runtime, "drafts")) ? readdir(join(runtime, "drafts")) : [];
  return { root, runtime, home, destination, run, command, draftEntries };
}

function ok(result: { exitCode: number; stderr: Uint8Array; stdout: Uint8Array }) {
  expect([result.exitCode, Buffer.from(result.stderr).toString()]).toEqual([0, ""]);
  return JSON.parse(Buffer.from(result.stdout).toString());
}

async function adoptApplyUndo(s: Awaited<ReturnType<typeof cli>>, original: string) {
  const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
  expect(adopted.conflicts).toEqual([]);
  expect(adopted.previewHash).toMatch(/^[a-f0-9]{64}$/);
  expect(adopted.nextActionJson).toBe(`${adopted.nextAction} --json`);
  expect(adopted.nextAction).toContain("gentlesmith v1 apply --profile");
  expect(await readFile(s.destination, "utf8")).toBe(original);
  const applied = ok(s.command(adopted.nextActionJson));
  expect(applied.status).toBe("applied");
  const after = await readFile(s.destination, "utf8");
  const again = ok(s.run(["v1", "preview", "--profile", adopted.draft.manifest, "--target", "claude", "--json"]));
  expect([again.conflicts, again.changes]).toEqual([[], []]);
  const undoPreview = ok(s.command(applied.undoPreviewAction));
  expect(ok(s.command(undoPreview.nextActionJson)).status).toBe("undone");
  expect(sha256(await readFile(s.destination))).toBe(sha256(original));
  return { adopted, after };
}

describe("gentlesmith adopt", () => {
  test.each([["with", `${HAND_WRITTEN}\n`], ["without", HAND_WRITTEN]])(
    "wraps a whole hand-written file %s a trailing newline in markers, then undoes to the original hash", async (_label, original) => {
      const s = await cli(original);
      try {
        const { adopted, after } = await adoptApplyUndo(s, original);
        expect(adopted.draft.artifacts.map((artifact: { heading?: string }) => artifact.heading ?? null))
          .toEqual([null, "Tone", "Safety", "Commits"]);
        expect(after).toBe(`${START}\n${original}${original.endsWith("\n") ? "" : "\n"}${END}`);
      } finally { await rm(s.root, { recursive: true, force: true }); }
    });

  test("adopts only the prefix before nested gentle-ai regions and keeps their bytes", async () => {
    const original = `${HAND_WRITTEN}\n\n${FOREIGN}`;
    const s = await cli(original);
    try {
      const { after } = await adoptApplyUndo(s, original);
      expect(after).toBe(`${START}\n${HAND_WRITTEN}\n${END}\n\n${FOREIGN}`);
      expect(after.endsWith(FOREIGN)).toBe(true);
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test.each([
    ["split unmanaged content", `Intro\n\n${FOREIGN}\nHand-written tail\n`, "split around foreign managed regions"],
    ["two Gentlesmith regions", `${START}\nx\n${END}\n${START}\ny\n${END}\n`, "more than one Gentlesmith region"],
    ["an empty file", "", "empty or whitespace-only"],
    ["malformed gentle-ai markers", "Intro\n<!-- gentle-ai:persona -->\nno close\n", "malformed managed-region markers"],
    ["a literal gentle-ai marker in prose", "Mention `<!-- gentle-ai:persona` in prose.\n", "literal gentle-ai marker"],
  ])("refuses %s without writing anything", async (_label, original, message) => {
    const s = await cli(original);
    try {
      const result = s.run(["adopt", "--target", "claude", "--json"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(message);
      expect(await readFile(s.destination, "utf8")).toBe(original);
      expect(await s.draftEntries()).toEqual([]);
      expect(existsSync(join(s.runtime, "previews"))).toBe(false);
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test.each([["with", `${HAND_WRITTEN}\n`], ["without", HAND_WRITTEN]])(
    "status reports an applied adoption %s a trailing newline in sync, then drift after a one-byte edit", async (_label, original) => {
      const s = await cli(original);
      try {
        const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
        expect(ok(s.command(adopted.nextActionJson)).status).toBe("applied");
        const status = () => ok(s.run(["status", "--json"])).targets.find((target: { name: string }) => target.name === "claude");
        const synced = status();
        expect([synced.syncState, synced.warnings]).toEqual(["in-sync", []]);
        const after = await readFile(s.destination, "utf8");
        await writeFile(s.destination, after.replace("Be direct.", "Be direcT."));
        expect(status().syncState).toBe("drifted");
      } finally { await rm(s.root, { recursive: true, force: true }); }
    });

  test("planning refuses an adopted profile whose destination bytes changed, writing nothing", async () => {
    const s = await cli(`${HAND_WRITTEN}\n`);
    try {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const edited = `${HAND_WRITTEN}\nEdited after adopt.\n`;
      await writeFile(s.destination, edited);
      const preview = ok(s.run(["v1", "preview", "--profile", adopted.draft.manifest, "--target", "claude", "--json"]));
      expect(preview.changes).toEqual([]);
      expect(preview.conflicts).toEqual(["Target claude destination no longer holds the adopted bytes; run gentlesmith adopt --target claude again."]);
      expect(preview.previewHash).toBeUndefined();
      expect(preview.nextActionJson).toBeUndefined();
      expect(await readFile(s.destination, "utf8")).toBe(edited);
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test("the documented recovery works: a stale apply is refused, adopt runs again, and the new apply wraps the edited bytes", async () => {
    const s = await cli(`${HAND_WRITTEN}\n`);
    try {
      const first = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const edited = `${HAND_WRITTEN}\nEdited after adopt.\n`;
      await writeFile(s.destination, edited);
      const stale = s.command(first.nextActionJson);
      expect(stale.exitCode).not.toBe(0);
      expect(stale.stderr.toString()).toContain("run gentlesmith adopt --target claude again");
      expect(await readFile(s.destination, "utf8")).toBe(edited);

      const second = ok(s.run(["adopt", "--target", "claude", "--json"]));
      expect(first.draft.directory).toBe(join(s.runtime, "drafts", `adopted-claude-${sha256(`${HAND_WRITTEN}\n`).slice(0, 12)}`));
      expect(second.draft.directory).toBe(join(s.runtime, "drafts", `adopted-claude-${sha256(edited).slice(0, 12)}`));
      expect(existsSync(first.draft.manifest)).toBe(true);
      expect(ok(s.command(second.nextActionJson)).status).toBe("applied");
      expect(await readFile(s.destination, "utf8")).toBe(`${START}\n${edited}${END}`);
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test("prints how to change content: apply the wrap, edit a draft section file, then run the exact preview", async () => {
    const original = `${HAND_WRITTEN}\n`;
    const s = await cli(original);
    try {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const quoted = (value: string) => `'${value}'`;
      const command = `gentlesmith v1 preview --profile ${quoted(adopted.draft.manifest)} --target 'claude'`;
      expect(adopted.editThenPreview).toEqual({
        afterApplying: "nextAction",
        sections: adopted.draft.artifacts.map((artifact: { ref: string; heading?: string }) => ({
          ref: artifact.ref, ...(artifact.heading === undefined ? {} : { heading: artifact.heading }),
          path: join(adopted.draft.directory, artifact.ref) })),
        command,
        commandJson: `${command} --json`,
      });
      expect(adopted.editThenPreview.sections.map((section: { path: string }) => existsSync(section.path))).toEqual([true, true, true, true]);

      ok(s.command(adopted.nextActionJson));
      const safety = adopted.editThenPreview.sections.find((section: { heading?: string }) => section.heading === "Safety").path;
      await writeFile(safety, `${await readFile(safety, "utf8")}- Run tests before committing.\n`);
      const preview = ok(s.command(adopted.editThenPreview.commandJson));
      expect(preview.conflicts).toEqual([]);
      expect(preview.changes.map((change: { action: string }) => change.action)).toEqual(["replace-block"]);
      expect(ok(s.command(preview.nextActionJson)).status).toBe("applied");
      expect(await readFile(s.destination, "utf8")).toContain("- Run tests before committing.\n");
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test("undoing a section edit and then the wrap returns the file to its original hash", async () => {
    const original = `${HAND_WRITTEN}\n`;
    const s = await cli(original);
    try {
      const adopted = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const wrap = ok(s.command(adopted.nextActionJson));
      const wrapped = await readFile(s.destination);
      const safety = adopted.editThenPreview.sections.find((section: { heading?: string }) => section.heading === "Safety").path;
      await writeFile(safety, `${await readFile(safety, "utf8")}- Run tests before committing.\n`);
      const edit = ok(s.command(ok(s.command(adopted.editThenPreview.commandJson)).nextActionJson));
      expect(edit.status).toBe("applied");

      const undoEdit = ok(s.command(edit.undoPreviewAction));
      expect(undoEdit.undoneSince).toEqual([]);
      expect(ok(s.command(undoEdit.nextActionJson)).status).toBe("undone");
      expect(await readFile(s.destination)).toEqual(wrapped);

      const undoWrap = ok(s.command(wrap.undoPreviewAction));
      expect(undoWrap.undoneSince.map((entry: { transaction: string }) => entry.transaction)).toEqual([edit.previewHash]);
      expect(ok(s.command(undoWrap.nextActionJson)).status).toBe("undone");
      expect(sha256(await readFile(s.destination))).toBe(sha256(original));
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test("human output lists the draft sections and the exact preview command after the apply action", async () => {
    const s = await cli(`${HAND_WRITTEN}\n`);
    try {
      const result = s.run(["adopt", "--target", "claude"]);
      expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
      const out = result.stdout.toString();
      const dir = join(s.runtime, "drafts", `adopted-claude-${sha256(`${HAND_WRITTEN}\n`).slice(0, 12)}`);
      expect(out).toContain(`  ${join(dir, "sections/01-preamble.md")} (text before the first H2)\n`);
      expect(out).toContain(`  ${join(dir, "sections/03-safety.md")} (## Safety)\n`);
      expect(out).toContain(`gentlesmith v1 preview --profile '${join(dir, "gentlesmith.profile.yaml")}' --target 'claude'\n`);
      expect(out.indexOf("To change the content")).toBeGreaterThan(out.indexOf("gentlesmith v1 apply"));
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test("refuses a missing target with the exact registration command", async () => {
    const s = await cli(`${HAND_WRITTEN}\n`, { install: false });
    try {
      const result = s.run(["adopt", "--target", "claude"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("gentlesmith target add claude");
      expect(await s.draftEntries()).toEqual([]);
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test("surfaces an unreadable registration instead of calling the target unregistered", async () => {
    const original = `${HAND_WRITTEN}\n`;
    const s = await cli(original);
    try {
      await writeFile(join(s.runtime, ".target-authority", "records", "claude.json"), "{ not json");
      const result = s.run(["adopt", "--target", "claude"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).not.toContain("is not registered");
      expect(result.stderr.toString()).toContain("Target claude registration is stale or invalid");
      expect(await readFile(s.destination, "utf8")).toBe(original);
      expect(await s.draftEntries()).toEqual([]);
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test("re-running adopt over unchanged bytes reuses its draft; an edited draft is still refused", async () => {
    const original = `${HAND_WRITTEN}\n`;
    const s = await cli(original);
    try {
      const first = ok(s.run(["adopt", "--target", "claude", "--json"]));
      const second = ok(s.run(["adopt", "--target", "claude", "--json"]));
      expect(second.draft.directory).toBe(first.draft.directory);
      expect([first.draft.reused, second.draft.reused]).toEqual([false, true]);
      expect(second.conflicts).toEqual([]);
      expect(second.previewHash).toMatch(/^[a-f0-9]{64}$/);
      expect(await s.draftEntries()).toHaveLength(1);
      expect(await readFile(s.destination, "utf8")).toBe(original);

      const section = join(first.draft.directory, first.draft.artifacts[1].ref);
      await writeFile(section, `${await readFile(section, "utf8")}User edit\n`);
      const third = s.run(["adopt", "--target", "claude", "--json"]);
      expect(third.exitCode).not.toBe(0);
      expect(third.stderr.toString()).toContain("Draft directory already exists");
      expect(await readFile(section, "utf8")).toEndWith("User edit\n");
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test("keeps a reused draft when the preview blocks", async () => {
    const original = `${HAND_WRITTEN}\n`;
    const s = await cli(original, { unsupportedGentleAi: true });
    try {
      const span = planAdoptionSpan(Buffer.from(original));
      const dir = join(s.runtime, "drafts", `adopted-claude-${span.adoptedSha256.slice(0, 12)}`);
      await writeAdoptionDraft(dir, buildAdoptionDraft({ adopted: span.adopted, profileName: "adopted-claude", targetName: "claude" }));
      const result = s.run(["adopt", "--target", "claude", "--json"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("ownership");
      expect(result.stderr.toString()).toContain("existing draft was kept");
      expect(existsSync(join(dir, "gentlesmith.profile.yaml"))).toBe(true);
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });

  test("removes its own draft and writes nothing when ownership preflight blocks", async () => {
    const original = `${HAND_WRITTEN}\n`;
    const s = await cli(original, { unsupportedGentleAi: true });
    try {
      const result = s.run(["adopt", "--target", "claude", "--json"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("ownership");
      expect(await readFile(s.destination, "utf8")).toBe(original);
      expect(await s.draftEntries()).toEqual([]);
      expect(existsSync(join(s.runtime, "previews", "profile-v1"))).toBe(false);
      expect(existsSync(join(s.root, "executed"))).toBe(false);
    } finally { await rm(s.root, { recursive: true, force: true }); }
  });
});
