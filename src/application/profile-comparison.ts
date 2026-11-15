import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { loadProfileManifest } from "../domain/profile";
import { buildResourceGraph, type ResourceGraph } from "../domain/resource-graph";

export type ProfileResourceKind = "artifact" | "capability" | "skill" | "target";

export interface ComparableProfileResource {
  key: string;
  kind: ProfileResourceKind;
  id: string;
  type?: string;
  privacy?: string;
  description?: string;
  exposure?: string;
  provider?: string;
  ownership?: string;
  portability?: string;
  targets?: string;
  mode?: string;
  contentFingerprint?: string;
  operationalFingerprint?: string;
}

export interface ChangedProfileResource {
  key: string;
  id: string;
  kind: ProfileResourceKind;
  reference: ComparableProfileResource;
  candidate: ComparableProfileResource;
  changes: string[];
}

export interface ProfileComparisonReport {
  reference: string;
  candidate: string;
  scope: "profile-contract";
  behaviorGuaranteed: false;
  status: "aligned" | "candidate-has-gaps";
  summary: {
    referenceResources: number;
    candidateResources: number;
    matched: number;
    missing: number;
    extra: number;
    changed: number;
  };
  missing: ComparableProfileResource[];
  extra: ComparableProfileResource[];
  changed: ChangedProfileResource[];
}

export async function compareProfileManifests(input: {
  referencePath: string;
  candidatePath: string;
}): Promise<ProfileComparisonReport> {
  const [referenceGraph, candidateGraph] = await Promise.all([
    loadGraph(input.referencePath),
    loadGraph(input.candidatePath),
  ]);

  const referenceResources = collectComparableResources(referenceGraph);
  const candidateResources = collectComparableResources(candidateGraph);
  const referenceByKey = indexByKey(referenceResources);
  const candidateByKey = indexByKey(candidateResources);

  const missing = referenceResources.filter((resource) => !candidateByKey.has(resource.key));
  const extra = candidateResources.filter((resource) => !referenceByKey.has(resource.key));
  const changed = referenceResources.flatMap((reference) => {
    const candidate = candidateByKey.get(reference.key);
    if (!candidate) return [];
    const changes = changedFields(reference, candidate);
    return changes.length > 0 ? [{
      key: reference.key,
      id: reference.id,
      kind: reference.kind,
      reference,
      candidate,
      changes,
    }] : [];
  });
  const matched = referenceResources.length - missing.length;

  return {
    reference: referenceGraph.profile.name,
    candidate: candidateGraph.profile.name,
    scope: "profile-contract",
    behaviorGuaranteed: false,
    status: missing.length === 0 && extra.length === 0 && changed.length === 0
      ? "aligned"
      : "candidate-has-gaps",
    summary: {
      referenceResources: referenceResources.length,
      candidateResources: candidateResources.length,
      matched,
      missing: missing.length,
      extra: extra.length,
      changed: changed.length,
    },
    missing,
    extra,
    changed,
  };
}

async function loadGraph(profilePath: string): Promise<ResourceGraph> {
  const profile = await loadProfileManifest(profilePath);
  return buildResourceGraph(profile, { baseDir: dirname(profilePath) });
}

function collectComparableResources(graph: ResourceGraph): ComparableProfileResource[] {
  return [
    ...graph.nodes.map((node) => ({
      key: `artifact:${node.id}`,
      kind: "artifact" as const,
      id: node.id,
      type: node.artifact.type,
      privacy: node.artifact.privacy ?? "public",
      description: node.artifact.description,
      exposure: node.exposure,
      contentFingerprint: fingerprint({
        body: canonicalText(node.body),
        description: node.artifact.description,
      }),
      operationalFingerprint: fingerprint({
        requires: canonicalRequirements(node.artifact.requires),
        overrides: node.overrides ?? {},
      }),
    })),
    ...graph.capabilities.map((capability) => ({
      key: `capability:${capability.id}`,
      kind: "capability" as const,
      id: capability.id,
      type: capability.type,
      privacy: capability.privacy ?? "public",
      description: capability.description,
      provider: capability.provider,
      ownership: capability.ownership,
      portability: capability.portability,
      targets: canonicalList(capability.targets),
      operationalFingerprint: fingerprint({
        env: [...(capability.env ?? [])]
          .map(({ name, required = false, secret = false, description }) => ({ name, required, secret, description }))
          .sort((left, right) => left.name.localeCompare(right.name)),
        localPaths: [...(capability.localPaths ?? [])]
          .map(({ path, required = false, description }) => ({ path, required, description }))
          .sort((left, right) => left.path.localeCompare(right.path)),
        overrides: capability.overrides ?? {},
      }),
    })),
    ...graph.skills.map((skill) => ({
      key: `skill:${skill.id}`,
      kind: "skill" as const,
      id: skill.id,
      type: skill.provider,
      privacy: skill.privacy ?? "public",
      description: skill.description,
      provider: skill.provider,
      ownership: skill.ownership,
      portability: skill.portability,
      targets: canonicalList(skill.targets),
      operationalFingerprint: fingerprint(skill.overrides ?? {}),
    })),
    ...Object.keys(graph.profile.targets ?? {}).sort().map((target) => ({
      key: `target:${target}`,
      kind: "target" as const,
      id: target,
      type: graph.profile.targets?.[target]?.adapter,
      privacy: "private",
      description: `Target ${target}`,
      mode: graph.profile.targets?.[target]?.mode,
      operationalFingerprint: fingerprint(graph.profile.targets?.[target]?.overrides ?? {}),
    })),
  ].sort((left, right) => left.key.localeCompare(right.key));
}

function indexByKey(resources: ComparableProfileResource[]): Map<string, ComparableProfileResource> {
  return new Map(resources.map((resource) => [resource.key, resource]));
}

function changedFields(reference: ComparableProfileResource, candidate: ComparableProfileResource): string[] {
  const fields: Array<keyof ComparableProfileResource> = [
    "kind", "type", "privacy", "description", "exposure", "provider", "ownership", "portability", "targets", "mode",
  ];
  const changes = fields
    .filter((field) => field !== "description" || reference.kind === "capability" || reference.kind === "skill")
    .filter((field) => reference[field] !== candidate[field])
    .map((field) => `${field}: ${reference[field] ?? "(none)"} -> ${candidate[field] ?? "(none)"}`);
  if (reference.contentFingerprint !== candidate.contentFingerprint) changes.push("content: changed");
  if (reference.operationalFingerprint !== candidate.operationalFingerprint) changes.push("operational metadata: changed");
  return changes;
}

function canonicalText(value: string): string {
  return `${value.replace(/\r\n?/g, "\n").trimEnd()}\n`;
}

function canonicalList(values: string[] | undefined): string | undefined {
  return values ? [...values].sort().join(",") : undefined;
}

function canonicalRequirements(value: ResourceGraph["nodes"][number]["artifact"]["requires"]): unknown {
  if (!value) return {};
  return {
    artifacts: [...(value.artifacts ?? [])].sort(),
    capabilities: [...(value.capabilities ?? [])].sort(),
    skills: [...(value.skills ?? [])].sort(),
  };
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
