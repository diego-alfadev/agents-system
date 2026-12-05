import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renderManagedMarkdown } from "../src/adapters/markdown-managed-block";
import { AdoptionRefusal, buildAdoptionDraft, planLegacyRegionAdoption, writeAdoptionDraft } from "../src/application/adopt-existing";
import { loadProfileManifest } from "../src/domain/profile";
import { buildResourceGraph } from "../src/domain/resource-graph";
import { AGENTS_SYSTEM, END, FOREIGN, INTERIOR, LEGACY, LEGACY_WITH_UNMANAGED, START, UNMANAGED, sha256 } from "./legacy-gentlesmith-fixture";

function refusal(source: string): string {
  try { planLegacyRegionAdoption(Buffer.from(source)); }
  catch (error) {
    expect(error).toBeInstanceOf(AdoptionRefusal);
    return (error as AdoptionRefusal).code;
  }
  throw new Error("expected adoption refusal");
}

describe("legacy region planning", () => {
  test("reads only the interior of the single Gentlesmith region and counts foreign regions", () => {
    const plan = planLegacyRegionAdoption(Buffer.from(LEGACY));
    expect(plan.interior.toString()).toBe(INTERIOR);
    expect(plan.interiorSha256).toBe(sha256(INTERIOR));
    expect(plan.fileSha256).toBe(sha256(LEGACY));
    expect(plan.syntax).toBe("gentlesmith-canonical");
    expect(plan.markersRewritten).toBe(false);
    expect(plan.foreignRegions).toBe(3);
    expect(plan.unmanaged).toEqual([]);
  });

  test("reports unmanaged lines between regions without adopting them", () => {
    const plan = planLegacyRegionAdoption(Buffer.from(LEGACY_WITH_UNMANAGED));
    expect(plan.interior.toString()).toBe(INTERIOR);
    expect(plan.unmanaged).toHaveLength(1);
    expect(plan.unmanaged[0]!.nonBlankLines).toBe(4);
    expect(plan.unmanaged[0]!.position).toBe("after-gentlesmith-region");
    const { start, end } = plan.unmanaged[0]!;
    expect(Buffer.from(LEGACY_WITH_UNMANAGED).subarray(start, end).toString()).toContain(UNMANAGED.trim());
  });

  test("the agents-system marker style is read the same way and its marker lines are flagged for rewrite", () => {
    const plan = planLegacyRegionAdoption(Buffer.from(AGENTS_SYSTEM));
    expect(plan.interior.toString()).toBe(INTERIOR);
    expect(plan.syntax).toBe("gentlesmith-legacy");
    expect(plan.markersRewritten).toBe(true);
  });

  test.each([
    ["two Gentlesmith regions", `${START}\nA\n${END}\n${START}\nB\n${END}\n`, "multiple-gentlesmith-regions"],
    ["canonical and agents-system regions", `${START}\nA\n${END}\n<!-- agents-system:start p -->\nB\n<!-- agents-system:end -->\n`, "multiple-gentlesmith-regions"],
    ["an unclosed Gentlesmith region", `${START}\nA\n${FOREIGN}`, "malformed-markers"],
    ["a malformed foreign region", `${START}\nA\n${END}\n<!-- gentle-ai:persona -->\nno close\n`, "malformed-markers"],
    ["a foreign-only file", FOREIGN, "no-gentlesmith-region"],
    ["a hand-written file", "# Notes\n", "no-gentlesmith-region"],
    ["an empty region", `${START}\n\n${END}\n`, "empty"],
    ["markers not on their own lines", `${START} inline ${END}\n`, "region-layout"],
    ["text before the open marker", `Notes ${START}\nBody\n${END}\n`, "region-layout"],
    ["text after the close marker", `${START}\nBody\n${END} trailing\n`, "region-layout"],
    ["a gentle-ai marker literal inside the region", `${START}\nSee <!-- gentle-ai:persona here\n${END}\n`, "foreign-marker-literal"],
  ])("refuses %s", (_label, source, code) => {
    expect(refusal(source)).toBe(code);
  });
});

describe("legacy adoption draft", () => {
  test("splits at fragment markers, names artifacts after them, and renders the exact interior", async () => {
    const root = await mkdtemp(join(tmpdir(), "adopt-legacy-draft-"));
    try {
      const plan = planLegacyRegionAdoption(Buffer.from(LEGACY));
      const draft = buildAdoptionDraft({ adopted: plan.interior, profileName: "adopted-claude", targetName: "claude", origin: "gentlesmith-region" });
      expect(draft.artifacts.map(({ name }) => name)).toEqual(["persona-core", "rules-safety", "rules-commits"]);
      expect(draft.artifacts.map(({ fragment }) => fragment)).toEqual(["persona/core", "rules/safety", "rules/commits"]);
      const slices = draft.artifacts.map(({ start, end }) => plan.interior.subarray(start, end).toString());
      expect(slices.join("")).toBe(INTERIOR);
      expect(slices[1]!.startsWith("<!-- fragment: rules/safety -->\n")).toBe(true);
      const { manifestPath } = await writeAdoptionDraft(join(root, "draft"), draft);
      const manifest = await loadProfileManifest(manifestPath);
      expect(manifest.adoption).toEqual({ render: "verbatim", sourceSha256: sha256(INTERIOR), origin: "gentlesmith-region" });
      const graph = await buildResourceGraph(manifest, { baseDir: dirname(manifestPath) });
      expect(renderManagedMarkdown({ graph, targetName: "claude" }).content).toBe(INTERIOR);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("without fragment markers it falls back to the per-H2 split", () => {
    const interior = Buffer.from("\n# Title\n\n## One\n\nBody\n\n## Two\n\nMore\n\n");
    const draft = buildAdoptionDraft({ adopted: interior, profileName: "p", targetName: "claude", origin: "gentlesmith-region" });
    expect(draft.artifacts.map(({ heading }) => heading)).toEqual([undefined, "One", "Two"]);
    expect(Buffer.concat(draft.artifacts.map(({ start, end }) => interior.subarray(start, end))).equals(interior)).toBe(true);
  });
});

