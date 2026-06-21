import type {
  ProfileCapabilityOwnership,
  ProfileCapabilityRef,
  ProfileManifestV1,
} from "../domain/profile";
import type { CapabilityCandidate } from "./detect-capabilities";
import type { SkillHit } from "./discover-skills";
import {
  findVerifiedRehydrationRecipe,
  findVerifiedExternalManager,
  type VerifiedRehydrationRecipe,
} from "./rehydration-recipes";

export type RehydrationStatus =
  | "present"
  | "missing-binary"
  | "missing-config"
  | "requires-secret"
  | "externally-managed"
  | "unsupported";

export type RehydrationAction =
  | "preserve"
  | "acquire-binary"
  | "review-configuration"
  | "provide-secret"
  | "use-external-manager"
  | "manual-review";

export type RehydrationBlocker =
  | { kind: "binary"; name: string }
  | { kind: "configuration"; target: string }
  | { kind: "environment"; name: string; secret: boolean }
  | { kind: "local-path"; path: string }
  | { kind: "external-manager"; provider?: string }
  | { kind: "adapter"; target: string };

export interface RehydrationEnvironmentEvidence {
  availableExecutables: string[];
  environmentVariables: string[];
  existingLocalPaths: string[];
}

export interface RehydrationPlanItem {
  kind: "capability" | "skill";
  id: string;
  target: string;
  status: RehydrationStatus;
  action: RehydrationAction;
  ownership: ProfileCapabilityOwnership;
  provider?: string;
  managerRoute?: string;
  evidencePath?: string;
  blockers: RehydrationBlocker[];
  recipe?: VerifiedRehydrationRecipe;
}

export interface RehydrationPlan {
  profile: string;
  readOnly: true;
  items: RehydrationPlanItem[];
  actions: RehydrationPlanAction[];
  summary: Record<"present" | "missingBinary" | "missingConfig" | "requiresSecret" | "externallyManaged" | "unsupported", number>;
}

export interface RehydrationPlanAction {
  key: string;
  action: Exclude<RehydrationAction, "preserve">;
  subject: string;
  resources: Array<{ kind: RehydrationPlanItem["kind"]; id: string; target: string }>;
  recipeIds: string[];
}

export function buildRehydrationPlan(input: {
  profile: ProfileManifestV1;
  capabilities: CapabilityCandidate[];
  skills: SkillHit[];
  environment?: RehydrationEnvironmentEvidence;
}): RehydrationPlan {
  const profileTargets = Object.keys(input.profile.targets ?? {}).sort();
  const environment = input.environment ?? emptyEnvironment();
  const items: RehydrationPlanItem[] = [];

  for (const capability of input.profile.capabilities ?? []) {
    const ownership = capability.ownership ?? "external";
    const recipe = findVerifiedRehydrationRecipe(capability.id, capability.type);
    const managerRoute = findVerifiedExternalManager(capability.id, capability.type);
    for (const target of resourceTargets(capability.targets, profileTargets)) {
      const detected = input.capabilities.find((candidate) =>
        candidate.id === capability.id &&
        candidate.target === target &&
        candidateCapabilityType(candidate) === capability.type
      );
      items.push(planCapability({
        capability,
        target,
        ownership,
        recipe,
        managerRoute,
        detected,
        environment,
      }));
    }
  }

  for (const skill of input.profile.skills ?? []) {
    const ownership = skill.ownership ?? "external";
    for (const target of resourceTargets(skill.targets, profileTargets)) {
      const detected = input.skills.find((candidate) =>
        candidate.name === skill.id && skillTarget(candidate.source) === target
      );
      items.push(detected
        ? presentItem({
            kind: "skill",
            id: skill.id,
            target,
            ownership,
            provider: skill.provider ?? detected.provider,
            evidencePath: detected.path,
          })
        : missingUnverifiedResource({
            kind: "skill",
            id: skill.id,
            target,
            ownership,
            provider: skill.provider,
          }));
    }
  }

  items.sort((left, right) =>
    `${left.kind}:${left.id}:${left.target}`.localeCompare(`${right.kind}:${right.id}:${right.target}`)
  );
  return {
    profile: input.profile.name,
    readOnly: true,
    items,
    actions: buildActions(items),
    summary: {
      present: count(items, "present"),
      missingBinary: count(items, "missing-binary"),
      missingConfig: count(items, "missing-config"),
      requiresSecret: count(items, "requires-secret"),
      externallyManaged: count(items, "externally-managed"),
      unsupported: count(items, "unsupported"),
    },
  };
}

function planCapability(input: {
  capability: ProfileCapabilityRef;
  target: string;
  ownership: ProfileCapabilityOwnership;
  recipe?: VerifiedRehydrationRecipe;
  managerRoute?: string;
  detected?: CapabilityCandidate;
  environment: RehydrationEnvironmentEvidence;
}): RehydrationPlanItem {
  const blockers = environmentBlockers(input.capability, input.environment);
  if (input.recipe && !input.environment.availableExecutables.includes(input.recipe.runtime.executable)) {
    blockers.push({ kind: "binary", name: input.recipe.runtime.executable });
  }
  if (!input.detected && input.recipe?.configurationTargets.includes(input.target)) {
    blockers.push({ kind: "configuration", target: input.target });
  }
  const missingSecret = blockers.some((blocker) => blocker.kind === "environment" && blocker.secret);
  if (missingSecret) {
    return item(input, "requires-secret", "provide-secret", blockers);
  }
  if (blockers.some((blocker) => blocker.kind === "binary")) {
    return item(input, "missing-binary", "acquire-binary", blockers);
  }
  if (blockers.length > 0) {
    return item(input, "missing-config", "review-configuration", blockers);
  }
  if (input.detected) {
    return presentItem({
      kind: "capability",
      id: input.capability.id,
      target: input.target,
      ownership: input.ownership,
      provider: input.capability.provider,
      evidencePath: input.detected.sourcePath,
      recipe: input.recipe,
    });
  }
  return missingUnverifiedResource({
    kind: "capability",
    id: input.capability.id,
    target: input.target,
    ownership: input.ownership,
    provider: input.capability.provider,
    managerRoute: input.managerRoute,
  });
}

function environmentBlockers(
  capability: ProfileCapabilityRef,
  environment: RehydrationEnvironmentEvidence,
): RehydrationBlocker[] {
  const blockers: RehydrationBlocker[] = [];
  for (const env of capability.env ?? []) {
    if ((env.required ?? true) && !environment.environmentVariables.includes(env.name)) {
      blockers.push({ kind: "environment", name: env.name, secret: env.secret ?? false });
    }
  }
  for (const localPath of capability.localPaths ?? []) {
    if ((localPath.required ?? true) && !environment.existingLocalPaths.includes(localPath.path)) {
      blockers.push({ kind: "local-path", path: localPath.path });
    }
  }
  return blockers;
}

function item(
  input: {
    capability: ProfileCapabilityRef;
    target: string;
    ownership: ProfileCapabilityOwnership;
    recipe?: VerifiedRehydrationRecipe;
    managerRoute?: string;
    detected?: CapabilityCandidate;
  },
  status: RehydrationStatus,
  action: RehydrationAction,
  blockers: RehydrationBlocker[],
): RehydrationPlanItem {
  return {
    kind: "capability",
    id: input.capability.id,
    target: input.target,
    status,
    action,
    ownership: input.ownership,
    provider: input.capability.provider,
    managerRoute: input.managerRoute,
    evidencePath: input.detected?.sourcePath,
    blockers,
    recipe: input.recipe,
  };
}

function buildActions(items: RehydrationPlanItem[]): RehydrationPlanAction[] {
  const actions = new Map<string, RehydrationPlanAction>();
  for (const item of items) {
    if (item.action === "preserve") continue;
    for (const blocker of item.blockers) {
      const { action, subject } = blockerAction(blocker);
      const key = `${action}:${subject}`;
      const current = actions.get(key) ?? {
        key,
        action,
        subject,
        resources: [],
        recipeIds: [],
      };
      current.resources.push({ kind: item.kind, id: item.id, target: item.target });
      if (item.recipe && !current.recipeIds.includes(item.recipe.id)) current.recipeIds.push(item.recipe.id);
      actions.set(key, current);
    }
  }
  return Array.from(actions.values())
    .map((action) => ({
      ...action,
      resources: action.resources.sort((left, right) =>
        `${left.kind}:${left.id}:${left.target}`.localeCompare(`${right.kind}:${right.id}:${right.target}`)
      ),
      recipeIds: action.recipeIds.sort(),
    }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

function blockerAction(blocker: RehydrationBlocker): {
  action: Exclude<RehydrationAction, "preserve">;
  subject: string;
} {
  switch (blocker.kind) {
    case "binary": return { action: "acquire-binary", subject: blocker.name };
    case "configuration": return { action: "review-configuration", subject: blocker.target };
    case "environment": return {
      action: blocker.secret ? "provide-secret" : "review-configuration",
      subject: blocker.name,
    };
    case "local-path": return { action: "review-configuration", subject: blocker.path };
    case "external-manager": return {
      action: "use-external-manager",
      subject: blocker.provider ?? "unknown",
    };
    case "adapter": return { action: "manual-review", subject: blocker.target };
  }
}

function presentItem(input: {
  kind: RehydrationPlanItem["kind"];
  id: string;
  target: string;
  ownership: ProfileCapabilityOwnership;
  provider?: string;
  managerRoute?: string;
  evidencePath?: string;
  recipe?: VerifiedRehydrationRecipe;
}): RehydrationPlanItem {
  return {
    ...input,
    status: "present",
    action: "preserve",
    blockers: [],
  };
}

function missingUnverifiedResource(input: {
  kind: RehydrationPlanItem["kind"];
  id: string;
  target: string;
  ownership: ProfileCapabilityOwnership;
  provider?: string;
  managerRoute?: string;
}): RehydrationPlanItem {
  const external = input.ownership === "external";
  const manager = input.managerRoute ?? input.provider;
  return {
    ...input,
    status: external ? "externally-managed" : "unsupported",
    action: external ? "use-external-manager" : "manual-review",
    blockers: external
      ? [{ kind: "external-manager", provider: manager }]
      : [{ kind: "adapter", target: input.target }],
  };
}

function count(items: RehydrationPlanItem[], status: RehydrationStatus): number {
  return items.filter((item) => item.status === status).length;
}

function emptyEnvironment(): RehydrationEnvironmentEvidence {
  return { availableExecutables: [], environmentVariables: [], existingLocalPaths: [] };
}

function candidateCapabilityType(candidate: CapabilityCandidate): "mcp" | "tool" | "hook" {
  if (candidate.kind === "mcp") return "mcp";
  if (candidate.kind === "hook") return "hook";
  return "tool";
}

function resourceTargets(declared: string[] | undefined, profileTargets: string[]): string[] {
  const targets = declared?.length ? declared : profileTargets;
  const unique = Array.from(new Set(targets)).sort();
  return unique.length > 0 ? unique : ["unscoped"];
}

function skillTarget(source: SkillHit["source"]): string | undefined {
  switch (source) {
    case "claude":
    case "codex":
    case "gemini":
    case "opencode":
      return source;
    default:
      return undefined;
  }
}
