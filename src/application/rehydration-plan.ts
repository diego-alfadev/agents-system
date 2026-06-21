import type { ProfileCapabilityOwnership, ProfileManifestV1 } from "../domain/profile";
import type { CapabilityCandidate } from "./detect-capabilities";
import type { SkillHit } from "./discover-skills";

export type RehydrationStatus = "present" | "missing-external" | "missing-adapter";
export type RehydrationAction = "preserve" | "request-external-install" | "await-adapter";

export interface RehydrationPlanItem {
  kind: "capability" | "skill";
  id: string;
  target: string;
  status: RehydrationStatus;
  action: RehydrationAction;
  ownership: ProfileCapabilityOwnership;
  provider?: string;
  evidencePath?: string;
}

export interface RehydrationPlan {
  profile: string;
  readOnly: true;
  items: RehydrationPlanItem[];
  summary: {
    present: number;
    missingExternal: number;
    missingAdapter: number;
  };
}

export function buildRehydrationPlan(input: {
  profile: ProfileManifestV1;
  capabilities: CapabilityCandidate[];
  skills: SkillHit[];
}): RehydrationPlan {
  const profileTargets = Object.keys(input.profile.targets ?? {}).sort();
  const items: RehydrationPlanItem[] = [];

  for (const capability of input.profile.capabilities ?? []) {
    const ownership = capability.ownership ?? "external";
    for (const target of resourceTargets(capability.targets, profileTargets)) {
      const detected = input.capabilities.find((candidate) =>
        candidate.id === capability.id &&
        candidate.target === target &&
        candidateCapabilityType(candidate) === capability.type
      );
      items.push(planItem({
        kind: "capability",
        id: capability.id,
        target,
        ownership,
        provider: capability.provider,
        present: Boolean(detected),
        evidencePath: detected?.sourcePath,
      }));
    }
  }

  for (const skill of input.profile.skills ?? []) {
    const ownership = skill.ownership ?? "external";
    for (const target of resourceTargets(skill.targets, profileTargets)) {
      const detected = input.skills.find((candidate) =>
        candidate.name === skill.id && skillTarget(candidate.source) === target
      );
      items.push(planItem({
        kind: "skill",
        id: skill.id,
        target,
        ownership,
        provider: skill.provider ?? detected?.provider,
        present: Boolean(detected),
        evidencePath: detected?.path,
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
    summary: {
      present: items.filter((item) => item.status === "present").length,
      missingExternal: items.filter((item) => item.status === "missing-external").length,
      missingAdapter: items.filter((item) => item.status === "missing-adapter").length,
    },
  };
}

function planItem(input: {
  kind: RehydrationPlanItem["kind"];
  id: string;
  target: string;
  ownership: ProfileCapabilityOwnership;
  provider?: string;
  present: boolean;
  evidencePath?: string;
}): RehydrationPlanItem {
  if (input.present) {
    return {
      kind: input.kind,
      id: input.id,
      target: input.target,
      status: "present",
      action: "preserve",
      ownership: input.ownership,
      provider: input.provider,
      evidencePath: input.evidencePath,
    };
  }
  const external = input.ownership === "external";
  return {
    kind: input.kind,
    id: input.id,
    target: input.target,
    status: external ? "missing-external" : "missing-adapter",
    action: external ? "request-external-install" : "await-adapter",
    ownership: input.ownership,
    provider: input.provider,
  };
}

function candidateCapabilityType(candidate: CapabilityCandidate): "mcp" | "tool" | "hook" {
  if (candidate.kind === "mcp") return "mcp";
  if (candidate.kind === "hook") return "hook";
  return "tool";
}

function resourceTargets(declared: string[] | undefined, profileTargets: string[]): string[] {
  const targets = declared?.length ? declared : profileTargets;
  return Array.from(new Set(targets)).sort();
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
