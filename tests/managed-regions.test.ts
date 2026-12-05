import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { join } from "node:path";
import { hasManagedBlock, stripManagedBlock } from "../bin/runtime";
import {
  assertMarkerFreePayload,
  inspectManagedRegions,
  spliceGentlesmithBytes,
} from "../src/domain/managed-regions";

const fixtures = join(import.meta.dir, "fixtures", "managed-regions");
const readFixture = (name: string) => Bun.file(join(fixtures, name)).text();
const decodeBase64 = (encoded: string) => Buffer.from(encoded, "base64");

interface ByteVectors {
  splice: Array<{
    name: string;
    placement: "prepend" | "append";
    sourceBase64: string;
    blockBase64: string;
    expectedBase64: string;
  }>;
  rejectedPayloads: Array<{ name: string; payloadBase64: string }>;
  acceptedPayloads: Array<{ name: string; payloadBase64: string }>;
}

const readByteVectors = async (): Promise<ByteVectors> =>
  Bun.file(join(fixtures, "byte-vectors.json")).json();

describe("managed region inspection", () => {
  test("normalizes canonical and legacy Gentlesmith pairs without losing syntax", async () => {
    for (const [file, syntax] of [
      ["canonical.md", "gentlesmith-canonical"],
      ["legacy.md", "gentlesmith-legacy"],
    ] as const) {
      const source = await readFixture(file);
      const inspection = inspectManagedRegions(source);

      expect(inspection.classification).toBe("gentlesmith-owned");
      expect(inspection.diagnostics).toEqual([]);
      expect(inspection.markers.map(({ owner, id, role, syntax }) => ({ owner, id, role, syntax }))).toEqual([
        { owner: "gentlesmith", id: "gentlesmith:document", role: "open", syntax },
        { owner: "gentlesmith", id: "gentlesmith:document", role: "close", syntax },
      ]);
      expect(inspection.topLevelSpans).toHaveLength(1);
      expect(source.slice(
        inspection.topLevelSpans[0].range.utf16Start,
        inspection.topLevelSpans[0].range.utf16End,
      )).toStartWith(inspection.markers[0].raw);
    }
  });

  test("preserves distinct nested gentle-ai IDs and recognizes both Synaptic pairs", async () => {
    const source = await readFixture("foreign-mixed.md");
    const inspection = inspectManagedRegions(source);
    const opens = inspection.markers.filter(({ role }) => role === "open");

    expect(inspection.classification).toBe("mixed-safe");
    expect(inspection.diagnostics).toEqual([]);
    expect(opens.map(({ owner, id, syntax }) => ({ owner, id, syntax }))).toEqual([
      { owner: "gentle-ai", id: "gentle-ai:sdd-orchestrator", syntax: "gentle-ai" },
      { owner: "gentle-ai", id: "gentle-ai:custom-agent:name", syntax: "gentle-ai" },
      { owner: "synaptic", id: "synaptic:document", syntax: "synaptic-document" },
      { owner: "synaptic", id: "synaptic:rules", syntax: "synaptic-rules" },
    ]);
    expect(inspection.spans.map(({ id, depth }) => ({ id, depth }))).toEqual([
      { id: "gentle-ai:sdd-orchestrator", depth: 0 },
      { id: "gentle-ai:custom-agent:name", depth: 1 },
      { id: "synaptic:document", depth: 0 },
      { id: "synaptic:rules", depth: 0 },
    ]);
    expect(inspection.topLevelSpans.map(({ id }) => id)).toEqual([
      "gentle-ai:sdd-orchestrator",
      "synaptic:document",
      "synaptic:rules",
    ]);
  });

  test("accepts verified Pi CodeGraph shared closes without weakening mismatch detection", async () => {
    // Copied from gentle-ai internal/components/uninstall/service_test.go at 055fd9f.
    const source = await readFixture("gentle-ai-pi-codegraph.md");
    const inspection = inspectManagedRegions(source);

    expect(inspection.classification).toBe("mixed-safe");
    expect(inspection.diagnostics).toEqual([]);
    expect(inspection.spans.map(({ id, close }) => ({ id, closeId: close.id }))).toEqual([
      { id: "gentle-ai:pi-codegraph-tool", closeId: "gentle-ai:pi-codegraph" },
      { id: "gentle-ai:pi-codegraph-guidance", closeId: "gentle-ai:pi-codegraph" },
    ]);
    expect(inspection.topLevelSpans).toHaveLength(2);

    const unsupportedAlias = inspectManagedRegions([
      "<!-- gentle-ai:pi-codegraph-other -->",
      "body",
      "<!-- /gentle-ai:pi-codegraph -->",
    ].join("\n"));
    expect(unsupportedAlias.classification).toBe("malformed");
    expect(unsupportedAlias.diagnostics.map(({ code }) => code)).toContain("mismatched-close");
    expect(unsupportedAlias.diagnostics.map(({ code }) => code)).toContain("unclosed-region");
  });

  test("reports end-exclusive UTF-16 string ranges and UTF-8 byte ranges", async () => {
    const source = await readFixture("foreign-mixed.md");
    const first = inspectManagedRegions(source).markers[0];

    expect(source.slice(first.range.utf16Start, first.range.utf16End)).toBe(first.raw);
    expect(first.range.utf8Start).toBe(Buffer.byteLength(source.slice(0, first.range.utf16Start)));
    expect(first.range.utf8End).toBe(first.range.utf8Start + Buffer.byteLength(first.raw));
    expect(first.range.utf8Start).toBeGreaterThan(first.range.utf16Start);
    expect({ line: first.line, column: first.column }).toEqual({ line: 2, column: 1 });
  });

  test("classifies unmanaged and whitespace-only foreign documents", async () => {
    expect(inspectManagedRegions("# Human only\n").classification).toBe("unmanaged");
    expect(inspectManagedRegions(await readFixture("foreign-only.md")).classification).toBe("foreign-only");
    expect(inspectManagedRegions("<!-- gentle-ai:persona-->\n").classification).toBe("unmanaged");
  });

  test("rejects malformed structures with deterministic marker diagnostics", async () => {
    const cases = [
      [await readFixture("duplicate.md"), "duplicate-id"],
      [await readFixture("mismatch.md"), "mismatched-close"],
      [await readFixture("crossing.md"), "crossing-close"],
      [await readFixture("cross-owner.md"), "cross-owner-nesting"],
      ["<!-- /gentle-ai:orphan -->", "orphan-close"],
      ["<!-- gentle-ai:unclosed -->", "unclosed-region"],
      ["<!-- gentle-ai:outer -->\n<!-- /gentle-ai:other -->\n<!-- /gentle-ai:outer -->", "mismatched-close"],
    ] as const;

    for (const [source, code] of cases) {
      const first = inspectManagedRegions(source);
      const diagnostic = first.diagnostics.find((item) => item.code === code);

      expect(first.classification).toBe("malformed");
      expect(diagnostic?.code).toBe(code);
      expect(source.slice(diagnostic!.utf16Offset, diagnostic!.utf16Offset + diagnostic!.raw.length)).toBe(diagnostic!.raw);
      expect(diagnostic!.byteOffset).toBe(Buffer.byteLength(source.slice(0, diagnostic!.utf16Offset)));
      expect(first.diagnostics).toEqual(inspectManagedRegions(source).diagnostics);
      expect(first.diagnostics.map(({ byteOffset }) => byteOffset)).toEqual(
        first.diagnostics.map(({ byteOffset }) => byteOffset).toSorted((a, b) => a - b),
      );
    }

    expect(inspectManagedRegions(await readFixture("cross-owner.md")).diagnostics[0]).toMatchObject({
      code: "cross-owner-nesting",
      owner: "synaptic",
      id: "synaptic:document",
      role: "open",
      raw: "<!-- BEGIN:SYNAPTIC -->",
      line: 2,
      column: 1,
    });
  });

  test("treats literal exact markers as control syntax and escaped examples as prose", () => {
    const balanced = "Example:\n<!-- gentle-ai:persona -->\nmanaged\n<!-- /gentle-ai:persona -->\n";

    expect(inspectManagedRegions(balanced).classification).toBe("mixed-safe");
    expect(inspectManagedRegions("Example: <!-- gentle-ai:persona -->").classification).toBe("malformed");
    expect(inspectManagedRegions("&lt;!-- gentle-ai:persona --&gt;").classification).toBe("unmanaged");
  });
});

describe("byte-safe managed region primitives", () => {
  test("replaces, prepends, and appends without changing source bytes", async () => {
    const { splice } = await readByteVectors();

    for (const vector of splice) {
      const source = decodeBase64(vector.sourceBase64);
      const original = Buffer.from(source);
      const block = decodeBase64(vector.blockBase64);
      const expected = decodeBase64(vector.expectedBase64);
      const result = spliceGentlesmithBytes(
        source,
        inspectManagedRegions(source.toString("utf8")),
        block,
        vector.placement,
      );

      expect(Buffer.compare(Buffer.from(result.bytes), expected), vector.name).toBe(0);
      expect(result.changed, vector.name).toBe(true);
      expect(Buffer.compare(source, original), `${vector.name} mutated its input`).toBe(0);

      const second = spliceGentlesmithBytes(
        result.bytes,
        inspectManagedRegions(Buffer.from(result.bytes).toString("utf8")),
        block,
        vector.placement,
      );
      expect(second.changed, `${vector.name} second splice`).toBe(false);
      expect(Buffer.compare(Buffer.from(second.bytes), expected), vector.name).toBe(0);
    }
  });

  test("rejects malformed documents before byte splicing", () => {
    const source = Buffer.from("<!-- gentle-ai-overlay:gentlesmith -->\nunclosed", "utf8");

    expect(() => spliceGentlesmithBytes(
      source,
      inspectManagedRegions(source.toString("utf8")),
      Buffer.from("replacement", "utf8"),
      "prepend",
    )).toThrow("malformed");
  });

  test("rejects every recognized balanced or unbalanced marker payload", async () => {
    const { rejectedPayloads, acceptedPayloads } = await readByteVectors();

    for (const { name, payloadBase64 } of rejectedPayloads) {
      const payload = decodeBase64(payloadBase64).toString("utf8");
      expect(() => assertMarkerFreePayload(payload, `fixture ${name}`)).toThrow(`fixture ${name}`);
    }
    for (const { name, payloadBase64 } of acceptedPayloads) {
      const payload = decodeBase64(payloadBase64).toString("utf8");
      expect(() => assertMarkerFreePayload(payload, `fixture ${name}`)).not.toThrow();
    }
  });

  test("keeps runtime compatibility helpers exact and non-normalizing", async () => {
    const vector = (await readByteVectors()).splice[0];
    const source = decodeBase64(vector.sourceBase64);
    const content = source.toString("utf8");
    const span = inspectManagedRegions(content).spans.find(({ owner }) => owner === "gentlesmith")!;
    const expected = Buffer.concat([
      source.subarray(0, span.range.utf8Start),
      source.subarray(span.range.utf8End),
    ]);

    expect(hasManagedBlock(content)).toBe(true);
    expect(Buffer.from(stripManagedBlock(content), "utf8")).toEqual(expected);
    expect(stripManagedBlock("  human only\r\n")).toBe("  human only\r\n");
  });

  test("detects an intact Gentlesmith block beside an unrelated malformed foreign marker", async () => {
    const content = `${await readFixture("canonical.md")}\nQuoted marker: <!-- gentle-ai:persona -->\n`;

    expect(hasManagedBlock(content)).toBe(true);
    expect(() => stripManagedBlock(content)).toThrow("Cannot splice malformed managed regions.");
  });
});
