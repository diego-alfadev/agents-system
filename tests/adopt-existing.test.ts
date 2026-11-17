import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renderManagedMarkdown } from "../src/adapters/markdown-managed-block";
import { AdoptionRefusal, buildAdoptionDraft, planAdoptionSpan, writeAdoptionDraft } from "../src/application/adopt-existing";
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
      const manifestPath = await writeAdoptionDraft(join(root, "draft"), draft);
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

  test("refuses to overwrite an existing draft directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "adopt-draft-"));
    try {
      const draft = buildAdoptionDraft({ adopted: Buffer.from("Text\n"), profileName: "p", targetName: "claude" });
      await writeAdoptionDraft(join(root, "draft"), draft);
      await expect(writeAdoptionDraft(join(root, "draft"), draft)).rejects.toThrow("already exists");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("the verbatim renderer rejects gentle-ai marker literals instead of emitting them", async () => {
    const root = await mkdtemp(join(tmpdir(), "adopt-draft-"));
    try {
      const draft = buildAdoptionDraft({ adopted: Buffer.from("Safe\n"), profileName: "p", targetName: "claude" });
      const manifestPath = await writeAdoptionDraft(join(root, "draft"), draft);
      const graph = await buildResourceGraph(await loadProfileManifest(manifestPath), { baseDir: dirname(manifestPath) });
      graph.nodes[0]!.rawBody = "Mention <!-- /gentle-ai:persona here\n";
      expect(() => renderManagedMarkdown({ graph, targetName: "claude" })).toThrow("gentle-ai marker literal");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("parseProfileManifest rejects a malformed adoption block", () => {
    expect(() => parseProfileManifest("schemaVersion: 1\nname: x\nartifacts: []\nadoption:\n  render: loose\n  sourceSha256: abc\n"))
      .toThrow("adoption");
  });
});
