import { describe, expect, test } from "bun:test";
import { mcpServerDefinitions } from "../src/domain/mcp-servers";

describe("mcpServerDefinitions", () => {
  test("keeps Claude user and local definitions of one name apart", () => {
    const config = { mcpServers: { engram: { command: "engram", args: ["mcp"] } }, projects: { "/p": { mcpServers: { engram: { url: "http://x" } } } } };
    expect(mcpServerDefinitions("claude-code", config, ["/p", "/p"]).map((item) => [item.name, item.local, item.command, item.url])).toEqual([
      ["engram", false, ["engram", "mcp"], undefined],
      ["engram", true, undefined, "http://x"],
    ]);
  });

  test("skips disabled Codex and OpenCode servers and reads both OpenCode shapes", () => {
    expect(mcpServerDefinitions("codex", { mcp_servers: { a: { command: "a" }, b: { command: "b", enabled: false } } }).map((item) => item.name)).toEqual(["a"]);
    expect(mcpServerDefinitions("opencode", { mcp: { a: { type: "local", command: ["a", "x"] }, b: { url: "u", enabled: false } } }).map((item) => [item.name, item.command])).toEqual([["a", ["a", "x"]]]);
    expect(mcpServerDefinitions("opencode", { mcp: { servers: { c: { url: "u" } } } }).map((item) => [item.name, item.url])).toEqual([["c", "u"]]);
  });
});
