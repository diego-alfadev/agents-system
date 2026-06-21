import type { ProfileCapabilityType } from "../domain/profile";

export interface VerifiedRehydrationRecipe {
  id: string;
  resource: {
    kind: "capability";
    id: string;
    type: ProfileCapabilityType;
  };
  runtime: {
    executable: string;
  };
  acquisition:
    | { kind: "external-manager"; provider: string }
    | { kind: "node-runtime"; package: string; version: string };
  configurationTargets: string[];
  evidence: {
    source: "verified-local-contract";
    verifiedAt: string;
  };
}

const VERIFIED_RECIPES: VerifiedRehydrationRecipe[] = [{
  id: "mcp-engram-v1",
  resource: { kind: "capability", id: "engram", type: "mcp" },
  runtime: { executable: "engram" },
  acquisition: { kind: "external-manager", provider: "gentle-ai" },
  configurationTargets: ["claude", "codex", "gemini", "opencode"],
  evidence: { source: "verified-local-contract", verifiedAt: "2026-06-21" },
}, {
  id: "mcp-context7-v2.2.5",
  resource: { kind: "capability", id: "context7", type: "mcp" },
  runtime: { executable: "npx" },
  acquisition: {
    kind: "node-runtime",
    package: "@upstash/context7-mcp",
    version: "2.2.5",
  },
  configurationTargets: ["claude", "codex", "gemini", "opencode"],
  evidence: { source: "verified-local-contract", verifiedAt: "2026-06-21" },
}];

export function findVerifiedRehydrationRecipe(
  id: string,
  type: ProfileCapabilityType,
): VerifiedRehydrationRecipe | undefined {
  return VERIFIED_RECIPES.find((recipe) =>
    recipe.resource.id === id && recipe.resource.type === type
  );
}

export function listVerifiedRehydrationRecipes(): VerifiedRehydrationRecipe[] {
  return VERIFIED_RECIPES.map((recipe) => ({
    ...recipe,
    resource: { ...recipe.resource },
    runtime: { ...recipe.runtime },
    acquisition: { ...recipe.acquisition },
    configurationTargets: [...recipe.configurationTargets],
    evidence: { ...recipe.evidence },
  }));
}

export function findVerifiedExternalManager(
  id: string,
  type: ProfileCapabilityType,
): string | undefined {
  if (type !== "tool") return undefined;
  if (id === "engram@engram" || id === "gentle-orchestrator" || id.startsWith("sdd-")) {
    return "gentle-ai";
  }
  return undefined;
}
