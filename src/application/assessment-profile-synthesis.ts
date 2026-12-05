import { createHash } from "node:crypto";
import type { AssessmentEnvironmentEvidence } from "./assessment-evidence";
import type { AssessmentIntent } from "./harness-assessment";
import type { ScanSetupResult } from "./scan-setup";
type SynthesisArtifactType = "context" | "rule" | "workflow" | "prompt";
type SynthesisPrivacy = "public" | "private" | "local";
type SynthesisExposure = "embed" | "mention" | "none";
export interface AssessmentProfileSynthesisV1 {
  schemaVersion: 1;
  description: string;
  artifacts: Array<{
    id: string; type: SynthesisArtifactType; description: string;
    privacy: SynthesisPrivacy; exposure: SynthesisExposure;
    tags?: string[]; body: string; evidenceRefs: string[];
    requires?: { artifacts?: string[]; capabilities?: string[]; skills?: string[] };
  }>;
  capabilityRefs: string[]; skillRefs: string[]; targets: string[];
}
export interface AssessmentSynthesisEvidence {
  evidenceRefs: string[];
  capabilities: Array<{ ref: string; id: string }>;
  skills: Array<{ ref: string; id: string }>;
  targets: string[];
}
const TYPES = new Set(["context", "rule", "workflow", "prompt"]);
const PRIVACY = new Set(["public", "private", "local"]);
const EXPOSURE = new Set(["embed", "mention", "none"]);
const SAFE_SECRET_REFERENCE = /^(?:\$\{env:[A-Z_][A-Z0-9_]*\}|\$\{[A-Z_][A-Z0-9_]*\}|\$[A-Z_][A-Z0-9_]*|<redacted>|\*+)$/i;
export function buildAssessmentSynthesisEvidence(
  scan: ScanSetupResult,
  intent: AssessmentIntent,
  environment?: AssessmentEnvironmentEvidence,
): AssessmentSynthesisEvidence {
  const capabilities = scan.capabilities.map(({ target, kind, id }) => ({ ref: `capability:${target}:${kind}:${id}`, id }));
  const skills = (scan.skills ?? []).map(({ source, name }) => ({ ref: `skill:${source}:${name}`, id: name }));
  const targets = new Set(scan.capabilities.map(({ target }) => target));
  for (const skill of scan.skills ?? []) if (["claude", "codex", "gemini", "opencode"].includes(skill.source)) targets.add(skill.source);
  for (const target of environment?.gentlesmith.targets ?? []) if (target.agent) targets.add(target.agent);
  const sourceRefs = scan.candidates.map((candidate) => ({ kind: candidate.kind, key: stable({
    kind: candidate.kind, confidence: candidate.confidence, recommended: candidate.recommended,
    reason: candidate.reason, notes: candidate.notes, sections: candidate.sections,
  }) })).sort((left, right) => left.key.localeCompare(right.key))
    .map(({ kind }, index) => `source:${kind}:${index}`);
  const evidenceRefs = new Set<string>([
    "intent:current-state",
    "intent:desired-state",
    ...intent.boundaries.map((_, index) => `intent:boundary:${index}`),
    ...sourceRefs,
    ...capabilities.map(({ ref }) => ref),
    ...skills.map(({ ref }) => ref),
    ...Array.from(targets, (target) => `target:${target}`),
    ...(environment?.instructionOwnership ?? []).map(({ evidenceClass, sha256 }) => `instruction:${evidenceClass}:${sha256}`),
    ...(environment?.gentlesmith.profiles ?? []).flatMap(({ name }, index) => name ? [`profile:${name}`] : [`profile:${index}`]),
    ...(environment?.gentleAi.statePath || environment?.gentleAi.installedAgents.length ? ["manager:gentle-ai"] : []),
  ]);
  return { evidenceRefs: [...evidenceRefs].sort(), capabilities: uniqueByRef(capabilities), skills: uniqueByRef(skills), targets: [...targets].sort() };
}
export function validateAssessmentProfileSynthesis(
  raw: unknown,
  evidence: AssessmentSynthesisEvidence,
) {
  try {
    const value = object(raw, "profileSynthesis");
    keys(value, ["schemaVersion", "description", "artifacts", "capabilityRefs", "skillRefs", "targets"], "profileSynthesis");
    if (value.schemaVersion !== 1) throw new Error("profileSynthesis.schemaVersion must be 1");
    const capabilityRefs = refs(value.capabilityRefs, "profileSynthesis.capabilityRefs", new Set(evidence.capabilities.map(({ ref }) => ref)));
    const skillRefs = refs(value.skillRefs, "profileSynthesis.skillRefs", new Set(evidence.skills.map(({ ref }) => ref)));
    const targets = refs(value.targets, "profileSynthesis.targets", new Set(evidence.targets));
    if (!Array.isArray(value.artifacts) || value.artifacts.length === 0) throw new Error("profileSynthesis.artifacts must be a non-empty array");
    const allowedEvidence = new Set(evidence.evidenceRefs);
    const artifacts = value.artifacts.map((item, index) => artifact(item, index, allowedEvidence));
    const artifactIds = new Set<string>();
    for (const item of artifacts) {
      if (artifactIds.has(item.id)) throw new Error(`profileSynthesis.artifacts contains duplicate id: ${item.id}`);
      artifactIds.add(item.id);
    }
    const capabilityIds = new Set(capabilityRefs.map((ref) => evidence.capabilities.find((item) => item.ref === ref)!.id));
    const skillIds = new Set(skillRefs.map((ref) => evidence.skills.find((item) => item.ref === ref)!.id));
    for (const item of artifacts) {
      for (const id of item.requires?.artifacts ?? []) if (!artifactIds.has(id)) throw new Error(`unknown artifact requirement: ${id}`);
      for (const id of item.requires?.capabilities ?? []) if (!capabilityIds.has(id)) throw new Error(`unknown capability requirement: ${id}`);
      for (const id of item.requires?.skills ?? []) if (!skillIds.has(id)) throw new Error(`unknown skill requirement: ${id}`);
    }
    const synthesis: AssessmentProfileSynthesisV1 = {
      schemaVersion: 1, description: safeText(value.description, "profileSynthesis.description"),
      artifacts: artifacts.sort((left, right) => left.id.localeCompare(right.id)), capabilityRefs, skillRefs, targets,
    };
    return { synthesis, digest: createHash("sha256").update(stable(synthesis)).digest("hex"), diagnostics: [] };
  } catch (error) {
    return { diagnostics: [error instanceof Error ? error.message : String(error)] };
  }
}
function artifact(raw: unknown, index: number, allowedEvidence: Set<string>): AssessmentProfileSynthesisV1["artifacts"][number] {
  const label = `profileSynthesis.artifacts[${index}]`;
  const value = object(raw, label);
  keys(value, ["id", "type", "description", "privacy", "exposure", "tags", "body", "evidenceRefs", "requires"], label);
  const id = portableId(value.id, `${label}.id`);
  const type = member(value.type, TYPES, `${label}.type`) as SynthesisArtifactType;
  const privacy = value.privacy === undefined ? "private" : member(value.privacy, PRIVACY, `${label}.privacy`) as SynthesisPrivacy;
  const exposure = value.exposure === undefined ? "embed" : member(value.exposure, EXPOSURE, `${label}.exposure`) as SynthesisExposure;
  const tags = value.tags === undefined ? undefined : ids(value.tags, `${label}.tags`);
  const body = bodyText(value.body, `${label}.body`);
  const evidenceRefs = refs(value.evidenceRefs, `${label}.evidenceRefs`, allowedEvidence, true);
  const requires = value.requires === undefined ? undefined : requirements(value.requires, `${label}.requires`);
  return {
    id, type, description: safeText(value.description, `${label}.description`), privacy, exposure,
    ...(tags ? { tags } : {}), body, evidenceRefs, ...(requires ? { requires } : {}),
  };
}

function requirements(raw: unknown, label: string) {
  const value = object(raw, label);
  keys(value, ["artifacts", "capabilities", "skills"], label);
  const list = (key: string) => value[key] === undefined ? undefined : ids(value[key], `${label}.${key}`);
  return { ...(list("artifacts") ? { artifacts: list("artifacts") } : {}), ...(list("capabilities") ? { capabilities: list("capabilities") } : {}), ...(list("skills") ? { skills: list("skills") } : {}) };
}

function refs(raw: unknown, label: string, allowed: Set<string>, required = false): string[] {
  if (!Array.isArray(raw) || (required && raw.length === 0)) throw new Error(`${label} must be ${required ? "a non-empty" : "an"} array`);
  const out = raw.map((item) => text(item, label));
  if (new Set(out).size !== out.length) throw new Error(`${label} contains duplicates`);
  for (const ref of out) if (!allowed.has(ref)) throw new Error(`${label} contains unknown reference: ${ref}`);
  return out.sort();
}

function ids(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array`);
  const out = raw.map((item) => portableId(item, label));
  if (new Set(out).size !== out.length) throw new Error(`${label} contains duplicates`);
  return out.sort();
}

function portableId(raw: unknown, label: string): string {
  const value = text(raw, label).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) throw new Error(`${label} must be a portable id`);
  return value;
}

function bodyText(raw: unknown, label: string): string {
  return `${safeText(raw, label)}\n`;
}

function rejectInlineSecrets(value: string, label: string): void {
  const assignments = value.matchAll(/\b[A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)\b["']?\s*[:=]\s*(?:"([^"]+)"|'([^']+)'|([^\s,;]+))/gi);
  for (const match of assignments) {
    const candidate = match[1] ?? match[2] ?? match[3];
    if (!SAFE_SECRET_REFERENCE.test(candidate)) {
      throw new Error(`${label} contains an inline secret`);
    }
  }
  if (/(?:\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+\/-]{16,}|[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s/]+@)/i.test(value)) {
    throw new Error(`${label} contains a secret-like literal`);
  }
}

function safeText(raw: unknown, label: string): string {
  const value = text(raw, label);
  rejectInlineSecrets(value, label);
  for (const match of value.matchAll(/\b(?:the\s+)?(?:api[\s_-]?key|password|token|secret|credentials?)\s+(?:(?:is|are)(?:\s+set\s+to)?|equals?|must\s+be|should\s+be)\s+(?:"([^"]+)"|'([^']+)'|([^\n,;.]+))/gi)) {
    if (!SAFE_SECRET_REFERENCE.test((match[1] ?? match[2] ?? match[3]).trim())) throw new Error(`${label} contains an inline secret`);
  }
  const withoutRefs = value.replace(/\$\{env:[A-Z_][A-Z0-9_]*\}/gi, "ENV_REFERENCE");
  if (/\b(?:provider|ownership|env|paths?|localpaths?|sourcepath|targets?)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\[[^\]]*\]|\{[^}]*\}|[^\s,;.]+)/i.test(withoutRefs) ||
    /\b(?:the\s+)?(?:(?:provider|owner|ownership|target|env(?:ironment)?|path)\s+(?:(?:is)(?:\s+set\s+to)?|equals?|must\s+be|should\s+be)|(?:providers|owners|targets|environment\s+variables|paths)\s+(?:(?:are)(?:\s+set\s+to)?|equal|must\s+be|should\s+be))\s+(?:"[^"]*"|'[^']*'|[^\n,;.]+)/i.test(withoutRefs) ||
    /(?:^|[\s("'`])(?:~\/[^\s"'`]+|\/(?!\/)[^\s"'`]+|[A-Z]:\\[^\s"'`]+|\\\\[^\\\s"'`]+\\[^\s"'`]+)/im.test(withoutRefs)) {
    throw new Error(`${label} contains operational metadata or a local absolute path`);
  }
  return value;
}

function text(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`${label} must be a non-empty string`);
  return raw.replace(/\r\n?/g, "\n").trim();
}

function member(raw: unknown, allowed: Set<string>, label: string): string {
  if (typeof raw !== "string" || !allowed.has(raw)) throw new Error(`${label} is unsupported`);
  return raw;
}

function object(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label} must be an object`);
  return raw as Record<string, unknown>;
}

function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new Error(`${label} contains unknown field: ${unknown}`);
}

function uniqueByRef<T extends { ref: string }>(items: T[]): T[] {
  return [...new Map(items.map((item) => [item.ref, item])).values()].sort((left, right) => left.ref.localeCompare(right.ref));
}

function stable(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value.replace(/\r\n?/g, "\n"));
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
