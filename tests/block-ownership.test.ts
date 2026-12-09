import { describe, expect, test } from "bun:test";
import { attributeBlocks, loadedBytesByOwner, type OwnedBlock } from "../src/domain/block-ownership";

const encode = (text: string) => new TextEncoder().encode(text);

function expectExactCover(blocks: OwnedBlock[], bytes: Uint8Array) {
  expect(blocks.reduce((sum, block) => sum + block.bytes, 0)).toBe(bytes.byteLength);
  let cursor = 0;
  for (const [index, block] of blocks.entries()) {
    expect(block.bytes).toBeGreaterThan(0);
    expect(block.startByte).toBe(cursor);
    cursor += block.bytes;
    if (index > 0) expect(block.startLine - blocks[index - 1].endLine).toBeOneOf([0, 1]);
  }
}

const shape = (blocks: OwnedBlock[]) => blocks.map(({ owner, id, diagnostic }) => ({ owner, id, diagnostic }));

describe("attributeBlocks", () => {
  test("a file without markers is one user block", () => {
    const bytes = encode("# rules\nbe direct\n");
    const blocks = attributeBlocks(bytes);
    expectExactCover(blocks, bytes);
    expect(blocks).toEqual([{ owner: "user", startByte: 0, bytes: bytes.byteLength, startLine: 1, endLine: 2 }]);
  });

  test("an empty file has no blocks", () => {
    expect(attributeBlocks(new Uint8Array())).toEqual([]);
  });

  test("attributes user text before, between and after gentle-ai, gentlesmith and synaptic regions", () => {
    const text = [
      "user intro",
      "<!-- gentle-ai:persona -->",
      "persona body",
      "<!-- /gentle-ai:persona -->",
      "between ñandú",
      "<!-- gentle-ai-overlay:gentlesmith -->",
      "overlay",
      "<!-- /gentle-ai-overlay:gentlesmith -->",
      "<!-- BEGIN:SYNAPTIC-RULES -->",
      "rules",
      "<!-- END:SYNAPTIC-RULES -->",
      "tail",
      "",
    ].join("\n");
    const bytes = encode(text);
    const blocks = attributeBlocks(bytes);
    expectExactCover(blocks, bytes);
    expect(shape(blocks)).toEqual([
      { owner: "user", id: undefined, diagnostic: undefined },
      { owner: "gentle-ai", id: "gentle-ai:persona", diagnostic: undefined },
      { owner: "user", id: undefined, diagnostic: undefined },
      { owner: "gentlesmith", id: "gentlesmith:document", diagnostic: undefined },
      { owner: "user", id: undefined, diagnostic: undefined },
      { owner: "synaptic", id: "synaptic:rules", diagnostic: undefined },
      { owner: "user", id: undefined, diagnostic: undefined },
    ]);
    expect(blocks[1]).toMatchObject({ startLine: 2, endLine: 4 });
    expect(blocks[3]).toMatchObject({ startLine: 6, endLine: 8 });
    expect(blocks[5]).toMatchObject({ startLine: 9, endLine: 11 });
    expect(blocks[6]).toMatchObject({ startLine: 11, endLine: 12 });
  });

  test("nested gentle-ai regions stay inside their top-level block", () => {
    const bytes = encode("<!-- gentle-ai:a -->\n<!-- gentle-ai:b -->x<!-- /gentle-ai:b -->\n<!-- /gentle-ai:a -->");
    const blocks = attributeBlocks(bytes);
    expectExactCover(blocks, bytes);
    expect(shape(blocks)).toEqual([{ owner: "gentle-ai", id: "gentle-ai:a", diagnostic: undefined }]);
  });

  test("an unclosed region makes the rest of the file unknown without throwing", () => {
    const bytes = encode("intro\n<!-- gentle-ai:persona -->\nbody\n<!-- gentle-ai:x -->y<!-- /gentle-ai:x -->\n");
    const blocks = attributeBlocks(bytes);
    expectExactCover(blocks, bytes);
    expect(shape(blocks)).toEqual([
      { owner: "user", id: undefined, diagnostic: undefined },
      { owner: "unknown", id: undefined, diagnostic: "unclosed-region" },
    ]);
  });

  test("an orphan close marker is unknown and the text around it stays user", () => {
    const bytes = encode("a\n<!-- /gentle-ai:persona -->\nb\n");
    const blocks = attributeBlocks(bytes);
    expectExactCover(blocks, bytes);
    expect(shape(blocks).map((block) => block.owner)).toEqual(["user", "unknown", "user"]);
    expect(blocks[1].diagnostic).toBe("orphan-close");
    expect(blocks[1].bytes).toBe("<!-- /gentle-ai:persona -->".length);
  });

  test("crossing regions are unknown from the first opener to the last close", () => {
    const bytes = encode("u\n<!-- gentle-ai:a -->1<!-- gentle-ai:b -->2<!-- /gentle-ai:a -->3<!-- /gentle-ai:b -->\nv");
    const blocks = attributeBlocks(bytes);
    expectExactCover(blocks, bytes);
    expect(shape(blocks)).toEqual([
      { owner: "user", id: undefined, diagnostic: undefined },
      { owner: "unknown", id: undefined, diagnostic: "crossing-close" },
      { owner: "user", id: undefined, diagnostic: undefined },
    ]);
  });

  test("a region of another owner nested inside gentle-ai makes the outer region unknown", () => {
    const bytes = encode("<!-- gentle-ai:a -->\n<!-- BEGIN:SYNAPTIC -->s<!-- END:SYNAPTIC -->\n<!-- /gentle-ai:a -->\nafter");
    const blocks = attributeBlocks(bytes);
    expectExactCover(blocks, bytes);
    expect(shape(blocks)).toEqual([
      { owner: "unknown", id: undefined, diagnostic: "cross-owner-nesting" },
      { owner: "user", id: undefined, diagnostic: undefined },
    ]);
  });

  test("marks blocks inside, partially cut by, or beyond the loaded byte count", () => {
    const head = "user head\n";
    const region = "<!-- gentle-ai:persona -->\nbody\n<!-- /gentle-ai:persona -->\n";
    const tail = "user tail\n";
    const bytes = encode(head + region + tail);
    const blocks = attributeBlocks(bytes, { loadedBytes: head.length + 10 });
    expectExactCover(blocks, bytes);
    expect(blocks.map(({ owner, cap }) => ({ owner, cap }))).toEqual([
      { owner: "user", cap: "inside" },
      { owner: "gentle-ai", cap: "partial" },
      { owner: "user", cap: "beyond" },
    ]);
    expect(loadedBytesByOwner(blocks, head.length + 10)).toEqual({ user: head.length, "gentle-ai": 10, gentlesmith: 0, synaptic: 0, unknown: 0 });
    expect(loadedBytesByOwner(blocks)).toEqual({ user: head.length + 1 + tail.length, "gentle-ai": region.length - 1, gentlesmith: 0, synaptic: 0, unknown: 0 });
  });

  test("a cap at a block boundary leaves the next block beyond, not partial", () => {
    const bytes = encode("abc\n<!-- BEGIN:SYNAPTIC -->x<!-- END:SYNAPTIC -->");
    expect(attributeBlocks(bytes, { loadedBytes: 4 }).map((block) => block.cap)).toEqual(["inside", "beyond"]);
  });
});
