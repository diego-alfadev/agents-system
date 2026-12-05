import { describe, expect, test } from "bun:test";
import {
  findVerifiedExternalManager,
  findVerifiedRehydrationRecipe,
  listVerifiedRehydrationRecipes,
} from "../src/application/rehydration-recipes";

describe("verified rehydration recipes", () => {
  test("exposes declarative Engram and Context7 contracts with dated evidence", () => {
    expect(findVerifiedRehydrationRecipe("engram", "mcp")).toMatchObject({
      id: "mcp-engram-v1",
      runtime: { executable: "engram" },
      acquisition: { kind: "external-manager", provider: "gentle-ai" },
      evidence: { source: "verified-local-contract", verifiedAt: "2026-06-21" },
    });
    expect(findVerifiedRehydrationRecipe("context7", "mcp")).toMatchObject({
      id: "mcp-context7-v2.2.5",
      runtime: { executable: "npx" },
      acquisition: { kind: "node-runtime", package: "@upstash/context7-mcp", version: "2.2.5" },
    });
    expect(findVerifiedRehydrationRecipe("context7", "tool")).toBeUndefined();
  });

  test("returns defensive recipe copies and separate external-manager routes", () => {
    const recipes = listVerifiedRehydrationRecipes();
    recipes[0].configurationTargets.length = 0;

    expect(listVerifiedRehydrationRecipes()[0].configurationTargets.length).toBeGreaterThan(0);
    expect(findVerifiedExternalManager("sdd-apply", "tool")).toBe("gentle-ai");
    expect(findVerifiedExternalManager("manual-tool", "tool")).toBeUndefined();
  });
});
