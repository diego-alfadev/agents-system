import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYAML, parseDocument, isScalar } from "yaml";
import { proveWriteFootprint, exactProfileScalarEdit, type WriteFootprintIntent } from "../domain/write-footprint";
import { readTargetRegistration } from "./target-registration";
import { applyProfileV1Transaction, profileV1FinalBytes, replayProfileV1Transaction, rollbackCompletedProfileV1Transaction, snapshotRegular, signature, previewHash, persistProfileV1Preview, assertProfileV1Preview, assertProfileV1ResourceSeparation } from "./profile-v1-transaction";
import type { OwnershipEvidenceBatch } from "../domain/ownership";
import { renderManagedMarkdown } from "../adapters/markdown-managed-block";
import { createGentleAiVersionObserver } from "../adapters/gentle-ai-version-observer";
import {
  createLocalManagerOwnershipEvidenceProviders,
  parseGentleAiState,
  type GentleAiVersionObservation,
} from "../adapters/local-manager-ownership-evidence";
import {
  inspectFilesystemIdentity,
  revalidateFilesystemIdentity,
  type FilesystemIdentityInput,
} from "../adapters/node-filesystem-identity";
import {
  prepareOwnershipPreflight,
  revalidateOwnershipPreflight,
} from "./ownership-preflight";
import {
  assertMarkerFreePayload,
  inspectManagedRegions,
  inspectManagedRegionBytes,
  spliceGentlesmithBytes,
} from "../domain/managed-regions";
import { loadProfileManifest } from "../domain/profile";
import { buildResourceGraph } from "../domain/resource-graph";
import {
  findMarkdownH2ByteSections,
  normalizeMarkdownH2Heading,
  retireMarkdownH2ByteSections,
  type RetiredMarkdownH2ByteSection,
} from "../domain/markdown-h2-sections";
import { FILE_SCOPED_GENTLE_AI_VERSIONS, SUPPORTED_GENTLE_AI_VERSIONS, type CompatibilityDecision } from "../domain/gentle-ai-compatibility";

interface MigrationPreviewRecord {
  target: string;
  sourcePath: string;
  sourceSha256: string;
  strategy: string;
}

interface DraftReview {
  draftSource?: string;
  migrationPreviews?: MigrationPreviewRecord[];
  sourceProfile?: string;
  desiredPersonaProof?: {
    schemaVersion: number;
    authority: string;
    sourceRef: string;
    artifactRef: string;
    sourceBodySha256: string;
  };
}

export interface InstalledMigrationTarget {
  name: string;
  path: string;
  agent: string;
  profile: string;
  destination: string;
  mode: string;
  enabled?: boolean;
}

interface MigrationTransaction {
  schemaVersion: 1;
  id: string;
  target: string;
  sourcePath: string;
  previewPath: string;
  backupPath: string;
  beforeSha256: string;
  appliedSha256: string;
  personaProofSha256?: string;
  manualRetirementSha256?: string;
  manualMarkedPersonaSha256?: string;
  manualMarkedPersonaCanonicalPath?: string;
  manualMarkedPersonaIntent?: "gentle-ai:persona";
  createdAt: string;
  status: "prepared" | "applying" | "applied" | "rolling-back" | "rolled-back";
  retiredSectionIntents?: string[];
  retiredManagedRegionIntents?: string[];
  rolledBackAt?: string;
}

export interface ApplyProfileMigrationInput {
  draftDir: string;
  target: string;
  runtimeHome: string;
  packageRoot?: string;
  homeDir: string;
  apply: boolean;
  retireSections?: readonly string[];
  retireManagedRegions?: readonly string[];
  retireMarkedPersona?: string;
  expectedPreviewSha?: string;
  expectedOperationSha?: string;
  expectedSourceSha?: string;
  expectedRetirementSha?: string;
  expectedPersonaProofSha?: string;
  expectedManualMarkedPersonaSha?: string;
  loadInstalledTarget?: (target: string) => Promise<InstalledMigrationTarget | null>;
  gentleAiVersionObserver?: () => Promise<GentleAiVersionObservation>;
  gentleAiCompatibilityDecision?: () => Promise<CompatibilityDecision>;
}

export interface ApplyProfileMigrationResult {
  target: string;
  sourcePath: string;
  previewPath: string;
  applied: boolean;
  changed: boolean;
  previewContent?: string;
  previewBytes?: Uint8Array;
  previewSha256?: string;
  operationSha256?: string;
  sourceSha256?: string;
  retirementSha256?: string;
  retiredSectionPreviews?: readonly { heading: string; bytes: Uint8Array; sha256: string }[];
  personaProofSha256?: string;
  manualMarkedPersonaSha256?: string;
  manualMarkedPersonaPreview?: { bytes: Uint8Array; sha256: string };
  retiredHeadings?: readonly string[];
  retiredManagedRegions?: readonly string[];
  transactionId?: string;
  backupPath?: string;
}

export interface RollbackProfileMigrationInput {
  transactionId: string;
  runtimeHome: string;
  homeDir: string;
  apply: boolean;
}

export interface RollbackProfileMigrationResult {
  transactionId: string;
  target: string;
  sourcePath: string;
  backupPath: string;
  rolledBack: boolean;
}

export interface ManualClaudePersonaInput {
  homeDir: string;
  runtimeHome: string;
  selectedRegion: string;
  apply: boolean;
  expectedSourceSha?: string;
  expectedPreviewSha?: string;
  expectedSelectedSha?: string;
}

export interface ManualClaudePersonaResult {
  sourcePath: string;
  previewPath: string;
  sourceSha256: string;
  previewSha256: string;
  selectedSha256: string;
  selectedBytes?: Uint8Array;
  previewBytes: Uint8Array;
  changed: boolean;
  applied: boolean;
  backupPath?: string;
  transactionId?: string;
}

interface ManualClaudePersonaPlan {
  sourcePath: string;
  lexicalSourcePath: string;
  current: Buffer;
  final: Buffer;
  selectedBytes?: Buffer;
  sourceSha256: string;
  previewSha256: string;
  selectedSha256?: string;
  sourceIdentity: string;
}

/** Manual byte selection only; this makes no claim about Gentle AI ownership or state. */
export async function retireManualClaudePersona(input: ManualClaudePersonaInput): Promise<ManualClaudePersonaResult> {
  if (input.selectedRegion !== "gentle-ai:persona") {
    throw new Error("Manual Claude persona retirement requires --select gentle-ai:persona.");
  }
  if (input.apply) {
    for (const [value, flag] of [
      [input.expectedSourceSha, "--expect-source-sha"],
      [input.expectedPreviewSha, "--expect-preview-sha"],
      [input.expectedSelectedSha, "--confirm-selected-sha"],
    ] as const) {
      if (!value) throw new Error(`Manual Claude persona --apply: ${flag} is required.`);
      if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error(`${flag} must be a SHA-256 value.`);
    }
  }
  const previewRoot = resolve(input.runtimeHome, "manual-persona");
  const previewPath = join(previewRoot, "migration-previews", "claude.md");
  const initial = await planManualClaudePersona(input);
  if (!input.apply) {
    await persistMigrationPreview(previewRoot, "claude", initial.final);
    return manualClaudePersonaResult(initial, previewPath);
  }
  const releaseLock = await acquireMigrationLock(input.runtimeHome, initial.sourcePath);
  try {
    const plan = await planManualClaudePersona(input);
    if (plan.sourcePath !== initial.sourcePath || plan.sourceIdentity !== initial.sourceIdentity) {
      throw new Error("Refusing manual persona retirement: canonical source identity drifted.");
    }
    if (plan.sourceSha256 !== input.expectedSourceSha!.toLowerCase()) {
      throw new Error("Refusing manual persona retirement: reviewed source SHA-256 does not match the live instruction file.");
    }
    if (plan.previewSha256 !== input.expectedPreviewSha!.toLowerCase()) {
      throw new Error("Refusing manual persona retirement: reviewed preview SHA-256 does not match the final document.");
    }
    if (!plan.selectedBytes) {
      const receiptInput = { target: "claude", runtimeHome: input.runtimeHome, homeDir: input.homeDir,
        expectedSourceSha: input.expectedSourceSha, expectedPreviewSha: input.expectedPreviewSha,
        expectedManualMarkedPersonaSha: input.expectedSelectedSha };
      if (!await hasAppliedManualMarkedPersonaReceipt({ input: receiptInput,
        transactionSourcePath: plan.lexicalSourcePath })) {
        throw new Error("Refusing manual persona retirement: selected marker is absent without an applied receipt.");
      }
      return manualClaudePersonaResult(plan, previewPath, input.expectedSelectedSha!.toLowerCase());
    }
    if (plan.selectedSha256 !== input.expectedSelectedSha!.toLowerCase()) {
      throw new Error("Refusing manual persona retirement: selected persona SHA-256 does not match the reviewed span.");
    }
    await assertNoSymlinkedAncestors(previewPath);
    const previewStat = await lstat(previewPath);
    if (!previewStat.isFile() || previewStat.isSymbolicLink()) {
      throw new Error("Refusing manual persona retirement: stored preview must be a regular file.");
    }
    const storedPreview = await resolveExistingInside(await realpath(previewRoot),
      join("migration-previews", "claude.md"), "stored manual persona preview");
    if (sha256(await readFile(storedPreview)) !== plan.previewSha256) {
      throw new Error("Refusing manual persona retirement: stored preview differs from reviewed preview SHA-256.");
    }
    const result = await applyMigrationTransaction({
      input: { target: "claude", runtimeHome: input.runtimeHome },
      record: { target: "claude", sourcePath: plan.lexicalSourcePath,
        sourceSha256: plan.sourceSha256, strategy: "manual-marked-persona" },
      result: { target: "claude", sourcePath: plan.sourcePath, previewPath, applied: false,
        changed: true, manualMarkedPersonaSha256: plan.selectedSha256 },
      sourcePath: plan.sourcePath, previewPath, current: plan.current, preview: plan.final,
      manualMarkedPersonaSha256: plan.selectedSha256,
      verifyWriteBoundary: async (phase) => {
        if (phase === "pre") {
          const refreshed = await planManualClaudePersona(input);
          if (refreshed.sourcePath !== plan.sourcePath || refreshed.sourceIdentity !== plan.sourceIdentity ||
            refreshed.sourceSha256 !== plan.sourceSha256 || refreshed.selectedSha256 !== plan.selectedSha256) {
            throw new Error("Refusing manual persona retirement: source identity or selected bytes drifted before write.");
          }
        }
      },
    });
    return { ...manualClaudePersonaResult(plan, previewPath), applied: true,
      backupPath: result.backupPath, transactionId: result.transactionId };
  } finally {
    await releaseLock();
  }
}

async function planManualClaudePersona(input: ManualClaudePersonaInput): Promise<ManualClaudePersonaPlan> {
  const lexicalSourcePath = resolve(input.homeDir, ".claude", "CLAUDE.md");
  await assertLexicalInstructionPath("claude", input.homeDir, lexicalSourcePath);
  const sourcePath = await resolveExistingInside(await realpath(resolve(input.homeDir)),
    lexicalSourcePath, "live Claude instruction path");
  await assertRecognizedInstructionPath("claude", input.homeDir, sourcePath);
  const sourceStat = await lstat(sourcePath);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error("Manual Claude persona retirement requires a regular instruction file.");
  }
  const current = await readFile(sourcePath);
  const sourceSha256 = sha256(current);
  const sourceIdentity = `${sourceStat.dev}:${sourceStat.ino}`;
  const inspection = inspectManagedRegions(current.toString("utf8"));
  assertValidManagedDocument(inspection, "Manual Claude persona source");
  assertManagedMarkerByteMapping(current, inspection, "Manual Claude persona source");
  const spans = inspection.spans.filter(({ owner, id, syntax }) =>
    owner === "gentle-ai" && id === "gentle-ai:persona" && syntax === "gentle-ai");
  if (spans.length === 0 && input.apply && input.expectedPreviewSha?.toLowerCase() === sourceSha256) {
    return { sourcePath, lexicalSourcePath, current, final: current,
      sourceSha256: input.expectedSourceSha!.toLowerCase(), previewSha256: sourceSha256,
      selectedSha256: input.expectedSelectedSha!.toLowerCase(), sourceIdentity };
  }
  if (spans.length !== 1 || spans[0]!.depth !== 0 ||
    inspection.markers.filter(({ id }) => id === "gentle-ai:persona").length !== 2) {
    throw new Error("Manual Claude persona retirement requires exactly one well-formed top-level persona span.");
  }
  const span = spans[0]!;
  if (inspection.spans.some((nested) => nested !== span &&
    nested.range.utf8Start >= span.range.utf8Start && nested.range.utf8End <= span.range.utf8End)) {
    throw new Error("Manual Claude persona retirement rejects nested managed regions.");
  }
  const selectedBytes = Buffer.from(current.subarray(span.range.utf8Start, span.range.utf8End));
  const final = removeManagedSpanBytes(current, span.range.utf8Start, span.range.utf8End);
  return { sourcePath, lexicalSourcePath, current, final, selectedBytes, sourceSha256,
    previewSha256: sha256(final), sourceIdentity,
    selectedSha256: sha256(JSON.stringify({
      contract: "gentlesmith.manual-claude-persona-retirement/v1", canonicalSourcePath: sourcePath,
      sourceIdentity, sourceSha256, markerId: "gentle-ai:persona",
      start: span.range.utf8Start, end: span.range.utf8End, selectedSha256: sha256(selectedBytes),
    })) };
}

function manualClaudePersonaResult(plan: ManualClaudePersonaPlan, previewPath: string,
  selectedSha256 = plan.selectedSha256!): ManualClaudePersonaResult {
  return { sourcePath: plan.sourcePath, previewPath, sourceSha256: plan.sourceSha256,
    previewSha256: plan.previewSha256, selectedSha256, selectedBytes: plan.selectedBytes,
    previewBytes: Buffer.from(plan.final), changed: Boolean(plan.selectedBytes), applied: false };
}

export async function applyProfileMigration(
  input: ApplyProfileMigrationInput,
): Promise<ApplyProfileMigrationResult> {
  requireSafeName(input.target, "target");
  const draftDir = await realpath(resolve(input.draftDir));
  const reviewPath = await resolveExistingInside(draftDir, "draft-review.json", "draft review");
  const review = JSON.parse(await readFile(reviewPath, "utf8")) as DraftReview;
  if (review.draftSource === "assessment-synthesis" || (input.retireManagedRegions ?? []).length > 0 || input.retireMarkedPersona) {
    return applySynthesizedProfileMigration(input, draftDir, review);
  }
  if ((input.retireSections ?? []).length > 0) {
    throw new Error("--retire-section is supported only for synthesized drafts.");
  }

  throw new Error("Legacy precomputed migration is retired: generate an assessment-synthesis draft, then preview coach migrate; use coach retire-persona for a separately selected exact manual operation. Existing coach rollback remains available.");
}

interface MigrationOperation { source: Buffer; final: Buffer; intent: WriteFootprintIntent; }

interface SynthesizedMigrationPlan {
  operations?: MigrationOperation[];
  sourcePath: string;
  transactionSourcePath: string;
  previewPath: string;
  current: Buffer;
  final: Buffer;
  changed: boolean;
  retiredSections: RetiredMarkdownH2ByteSection[];
  retiredManagedRegions: string[];
  retirementPreviouslyApplied: boolean;
  retirementSha256?: string;
  personaProofSha256?: string;
  manualMarkedPersonaSha256?: string;
  manualMarkedPersonaPreview?: { bytes: Uint8Array; sha256: string };
  revalidatePersonaProof?: () => Promise<void>;
}

async function applySynthesizedProfileMigration(
  input: ApplyProfileMigrationInput,
  draftDir: string,
  review: DraftReview,
): Promise<ApplyProfileMigrationResult> {
  if ((review.migrationPreviews ?? []).length !== 0 && !review.desiredPersonaProof) {
    throw new Error("Synthesized drafts must not contain precomputed migration previews.");
  }
  const retireManagedRegions = canonicalManagedRegionIntents(input.retireManagedRegions ?? []);
  const manualMarkedPersona = input.retireMarkedPersona !== undefined;
  if (manualMarkedPersona) {
    if (review.draftSource !== "assessment-synthesis") {
      throw new Error("Manual marked-persona retirement requires a synthesized assessment draft.");
    }
    if (input.retireMarkedPersona !== "gentle-ai:persona" || input.target !== "claude") {
      throw new Error("Manual marked-persona retirement supports only gentle-ai:persona on target claude.");
    }
    if (retireManagedRegions.length > 0 || (input.retireSections ?? []).length > 0) {
      throw new Error("Manual marked-persona retirement cannot be combined with other retirement intents.");
    }
    if (input.apply && !input.expectedSourceSha) {
      throw new Error("Manual marked-persona --apply: --expect-source-sha is required.");
    }
    if (input.apply && !input.expectedManualMarkedPersonaSha) {
      throw new Error("Manual marked-persona --apply: --confirm-marked-persona-sha is required.");
    }
    if (input.expectedManualMarkedPersonaSha && !/^[a-f0-9]{64}$/i.test(input.expectedManualMarkedPersonaSha)) {
      throw new Error("--confirm-marked-persona-sha must be a SHA-256 value.");
    }
    if (input.expectedSourceSha && !/^[a-f0-9]{64}$/i.test(input.expectedSourceSha)) {
      throw new Error("--expect-source-sha must be a SHA-256 value.");
    }
  }
  if (retireManagedRegions.length > 0) {
    if (retireManagedRegions.length !== 1 || retireManagedRegions[0] !== "gentle-ai:persona") {
      throw new Error("Orphaned managed-region retirement supports only gentle-ai:persona.");
    }
    if (input.target !== "claude") {
      throw new Error("Orphaned gentle-ai:persona retirement is supported only for target claude.");
    }
    if ((input.retireSections ?? []).length > 0) {
      throw new Error("Orphaned managed-region retirement cannot be combined with H2 section retirement.");
    }
    if (input.apply && !input.expectedSourceSha) {
      throw new Error("Orphaned gentle-ai:persona --apply: --expect-source-sha is required.");
    }
    if (input.expectedSourceSha && !/^[a-f0-9]{64}$/i.test(input.expectedSourceSha)) {
      throw new Error("--expect-source-sha must be a SHA-256 value.");
    }
    if (input.apply && !input.expectedPersonaProofSha) {
      throw new Error("Orphaned gentle-ai:persona --apply: --expect-persona-proof-sha is required.");
    }
    if (input.expectedPersonaProofSha && !/^[a-f0-9]{64}$/i.test(input.expectedPersonaProofSha)) {
      throw new Error("--expect-persona-proof-sha must be a SHA-256 value.");
    }
  }
  if (input.apply && !input.expectedPreviewSha) {
    throw new Error("Synthesized migration --apply: --expect-preview-sha is required.");
  }
  if (input.expectedPreviewSha && !/^[a-f0-9]{64}$/i.test(input.expectedPreviewSha)) {
    throw new Error("--expect-preview-sha must be a SHA-256 value.");
  }
  if ((input.retireSections ?? []).length > 0) {
    if (input.apply && !input.expectedSourceSha) {
      throw new Error("Manual H2 retirement --apply: --expect-source-sha is required.");
    }
    if (input.expectedSourceSha && !/^[a-f0-9]{64}$/i.test(input.expectedSourceSha)) {
      throw new Error("--expect-source-sha must be a SHA-256 value.");
    }
    if (input.apply && !input.expectedRetirementSha) {
      throw new Error("Manual H2 retirement --apply: --confirm-retirement-sha is required.");
    }
    if (input.expectedRetirementSha && !/^[a-f0-9]{64}$/i.test(input.expectedRetirementSha)) {
      throw new Error("--confirm-retirement-sha must be a SHA-256 value.");
    }
  }

  // Final text alone cannot authorize changed source, selection or registration.
  const operation = coachOperation(input);
  if (input.apply && input.expectedOperationSha) {
    const manifestPath = await resolveExistingInside(draftDir, "gentlesmith.profile.yaml", "profile manifest");
    if (await replayProfileV1Transaction(input.runtimeHome, input.target, input.expectedOperationSha, manifestPath)) {
      const reviewed = JSON.parse((await snapshotRegular(join(input.runtimeHome, "previews", "profile-v1", `${input.target}-${input.expectedOperationSha}.json`))).bytes.toString());
      if (reviewed.payload.intent.operation !== operation || sha256(profileV1FinalBytes(reviewed.payload.intent)) !== input.expectedPreviewSha) throw new Error("Coach applied receipt selection or final preview mismatch.");
      return { target: input.target, sourcePath: reviewed.payload.intent.destination, previewPath: join(draftDir, "migration-previews", `${input.target}.md`), applied: false, changed: false,
        previewSha256: input.expectedPreviewSha, operationSha256: input.expectedOperationSha };
    }
  }
  const initial = await planSynthesizedProfileMigration(input, draftDir, review);
  const authority = await prepareCoachAuthority(input, draftDir, initial);
  const result = { ...synthesizedResult(input.target, initial), operationSha256: authority.hash };
  if (!input.apply) {
    await persistMigrationPreview(draftDir, input.target, initial.final);
    await persistProfileV1Preview(input.runtimeHome, authority.files, authority.intent);
    return { ...result, previewPath: join(draftDir, "migration-previews", `${input.target}.md`) };
  }
  if (!input.expectedOperationSha || !/^[a-f0-9]{64}$/.test(input.expectedOperationSha)) {
    throw new Error("Synthesized migration --apply: --expect-operation-sha from the persisted preview is required.");
  }
  if ((initial.retiredSections.length || input.retireMarkedPersona) && sha256(initial.current) !== input.expectedSourceSha?.toLowerCase()) throw new Error("Refusing migration: reviewed source SHA-256 does not match.");
  if (sha256(initial.final) !== input.expectedPreviewSha?.toLowerCase()) throw new Error("Refusing migration: reviewed preview SHA-256 does not match the final document.");
  if (initial.retiredSections.length && initial.retirementSha256 !== input.expectedRetirementSha?.toLowerCase()) throw new Error("Refusing migration: selected retirement SHA-256 does not match.");
  if (input.retireMarkedPersona && initial.manualMarkedPersonaSha256 !== input.expectedManualMarkedPersonaSha?.toLowerCase()) throw new Error("Refusing migration: selected marked-persona SHA-256 does not match.");
  const stored = await snapshotRegular(join(draftDir, "migration-previews", `${input.target}.md`));
  if (!stored.bytes.equals(initial.final)) throw new Error("Refusing migration: stored final-document preview was tampered.");
  if (authority.hash !== input.expectedOperationSha) throw new Error("Refusing migration: reviewed operation preview drifted (source, identity, selection, evidence or registration).");
  await assertProfileV1Preview(input.runtimeHome, authority.hash, authority.files, authority.intent);
  const releaseLock = await acquireMigrationLock(input.runtimeHome, initial.sourcePath);
  try {
    await applyProfileV1Transaction({ runtimeHome: input.runtimeHome, targetName: input.target,
      target: authority.target, destination: authority.destination, sources: authority.sources,
      binding: authority.intent.binding, finalContent: authority.intent.finalContent, finalBytesBase64: authority.intent.finalBytesBase64,
      expectedHash: authority.hash, authorityHash: authority.intent.authorityHash, operation: authority.intent.operation,
      validateDestination: authority.validateDestination,
      validate: async () => {
        const currentReview = JSON.parse(await readFile(join(draftDir, "draft-review.json"), "utf8")) as DraftReview;
        const current = await planSynthesizedProfileMigration(input, draftDir, currentReview);
        const fresh = await prepareCoachAuthority(input, draftDir, current);
        if (fresh.hash !== authority.hash) throw new Error("Coach operation authority drifted under lock.");
        if (!(await snapshotRegular(stored.path)).bytes.equals(initial.final)) throw new Error("Stored final-document preview drifted under lock.");
      } });
    return { ...result, applied: true, transactionId: `coach-${input.target}-${authority.hash}`,
      backupPath: join(input.runtimeHome, "transactions", "profile-v1", "completed", `${input.target}-${authority.hash}`, "destination.before") };
  } finally { await releaseLock(); }
}

function coachOperation(input: ApplyProfileMigrationInput, plan?: SynthesizedMigrationPlan): string {
  return "coach:" + JSON.stringify({ target: input.target, sections: canonicalRetirementIntents(input.retireSections ?? []),
    marked: input.retireMarkedPersona ?? null,
    source: (input.retireMarkedPersona || (input.retireSections ?? []).length) ? (plan ? sha256(plan.current) : input.expectedSourceSha ?? null) : null,
    selectedH2: plan ? plan.retirementSha256 ?? null : input.expectedRetirementSha ?? null,
    selectedPersona: plan ? plan.manualMarkedPersonaSha256 ?? null : input.expectedManualMarkedPersonaSha ?? null });
}

async function prepareCoachAuthority(input: ApplyProfileMigrationInput, draftDir: string, plan: SynthesizedMigrationPlan) {
  let registration;
  try { registration = await readTargetRegistration(input.runtimeHome, input.target); }
  catch (error) { throw new Error(`Target registration stale or invalid; preview target adopt ${input.target} before migration. ${errorMessage(error)}`); }
  if (!registration) throw new Error(`Target registration required; run target adopt ${input.target} preview, then its exact-hash apply before migration.`);
  const manifestPath = join(draftDir, "gentlesmith.profile.yaml");
  const manifest = await loadProfileManifest(manifestPath);
  const sources = await Promise.all([manifestPath, ...manifest.artifacts.map(a => resolve(draftDir, a.ref)), join(draftDir, "draft-review.json")].map(p => snapshotRegular(p)));
  const target = await snapshotRegular(join(input.runtimeHome, "targets", `${input.target}.yaml`));
  if (registration.resource.sha256 !== sha256(target.bytes) || registration.resource.dev !== target.dev || registration.resource.ino !== target.ino) throw new Error("Coach target registration/source identity drift.");
  const destination = await snapshotRegular(plan.transactionSourcePath);
  await assertProfileV1ResourceSeparation(target, destination, sources);
  if (!destination.bytes.equals(plan.current)) throw new Error("Coach source drift while planning.");
  const document = parseDocument(target.bytes.toString("utf8"));
  const scalar = document.get("profile", true), oldProfile = document.get("profile");
  if (document.errors.length || !isScalar(scalar) || !scalar.range || typeof oldProfile !== "string") throw new Error("Invalid target profile scalar.");
  const binding = target.bytes.toString().slice(0, scalar.range[0]) + JSON.stringify(manifestPath) + target.bytes.toString().slice(scalar.range[1]);
  if (!exactProfileScalarEdit(target.bytes.toString(), binding, oldProfile, manifestPath)) throw new Error("Coach binding is not an exact profile-scalar edit.");
  const identities = await Promise.all([target, destination, ...sources].map(f => inspectFilesystemIdentity({ lexicalPath: f.path, home: "/", cwd: "/", caseMode: "unknown" })));
  const parents = await Promise.all(identities.map(async i => { const path = dirname(i.canonicalPath); const p = await lstat(path); return { path, dev: p.dev, ino: p.ino }; }));
  const authorized = await authorizeSynthesizedMigration(input, plan.sourcePath, plan.retiredSections, plan.retiredManagedRegions, Boolean(input.retireMarkedPersona));
  const proofs = (plan.operations ?? []).map(operation => {
    const preview = proveWriteFootprint({ phase: "preview", identity: identities[1]!, source: operation.source, final: operation.final, intent: operation.intent, evidence: authorized.evidence });
    if (preview.status !== "allow") throw new Error(`Coach write footprint blocked: ${preview.reason}`);
    if (input.apply) {
      const applied = proveWriteFootprint({ phase: "apply", identity: identities[1]!, source: operation.source, final: operation.final, intent: operation.intent, evidence: authorized.evidence,
        reviewedProofSha256: preview.proof.sha256, selectedByteConfirmationSha256: preview.proof.selectedSha256 });
      if (applied.status !== "allow") throw new Error(`Coach write footprint blocked: ${applied.reason}`);
    }
    return preview.proof;
  });
  let intermediate = plan.current;
  for (const operation of plan.operations ?? []) { if (!operation.source.equals(intermediate)) throw new Error("Coach operation composition mismatch."); intermediate = operation.final; }
  if (!intermediate.equals(plan.final)) throw new Error("Coach final bytes lack an exact operation proof.");
  const authorityHash = sha256(JSON.stringify({ contract: "gentlesmith.coach-migration/v2", target: input.target,
    registration, identities, parents, proofs, selection: { sections: input.retireSections ?? [], marked: input.retireMarkedPersona },
    binding: { source: sha256(target.bytes), final: sha256(binding) }, evidence: authorized.evidence.map(({ observedAt, ...batch }) => batch) }));
  const intent = { target: input.target, destination: destination.path, binding, finalContent: "", authorityHash, operation: coachOperation(input, plan), finalBytesBase64: plan.final.toString("base64") };
  const files = [...sources, target, destination];
  // This preflight is scoped to the original destination operation/evidence;
  // our controlled target scalar/registration transition is not one of its sources.
  return { target, destination, sources, files, intent, hash: previewHash(files, intent),
    validateDestination: () => authorized.revalidate("pre") };
}

async function planSynthesizedProfileMigration(
  input: ApplyProfileMigrationInput,
  draftDir: string,
  review: DraftReview,
): Promise<SynthesizedMigrationPlan> {
  const installedTarget = await input.loadInstalledTarget?.(input.target);
  if (!installedTarget) {
    throw new Error(`Synthesized migration requires a trusted installed target: ${input.target}.`);
  }
  await assertTrustedInstalledTarget(input, installedTarget);
  const actualTarget = parseYAML(await readFile(installedTarget.path, "utf8"));
  for (const field of ["agent", "profile", "destination", "mode", "enabled"] as const) {
    Object.assign(installedTarget, { [field]: actualTarget[field] });
  }
  if (installedTarget.enabled === false) {
    throw new Error(`Installed target ${input.target} is disabled.`);
  }
  if (installedTarget.agent !== input.target) {
    throw new Error(
      `Installed target ${input.target} has mismatched agent identity ${installedTarget.agent}.`,
    );
  }
  if (installedTarget.mode !== "prepend" && installedTarget.mode !== "managed-block") {
    throw new Error(
      `Installed target ${input.target} does not support bounded markdown migration.`,
    );
  }

  const destination = resolveHomeDestination(installedTarget.destination, input.homeDir);
  await assertLexicalInstructionPath(input.target, input.homeDir, destination);
  const sourcePath = await resolveExistingInside(
    await realpath(resolve(input.homeDir)),
    destination,
    "live instruction path",
  );
  await assertRecognizedInstructionPath(input.target, input.homeDir, sourcePath);

  const manifestPath = await resolveExistingInside(
    draftDir,
    "gentlesmith.profile.yaml",
    "synthesized profile manifest",
  );
  const manifestBytes = await readFile(manifestPath);
  const manifest = await loadProfileManifest(manifestPath);
  const profileTarget = manifest.targets?.[input.target];
  if (!profileTarget) {
    throw new Error(`Synthesized Profile v1 does not declare target ${input.target}.`);
  }
  if (profileTarget.adapter !== "markdown-managed-block") {
    throw new Error(
      `Synthesized Profile v1 target ${input.target} does not support markdown-managed-block.`,
    );
  }
  const graph = await buildResourceGraph(manifest, { baseDir: draftDir });
  const requestedManagedRegions = canonicalManagedRegionIntents(input.retireManagedRegions ?? []);
  const personaProofSha256 = requestedManagedRegions.length > 0
    ? await desiredPersonaProofSha(input, graph, installedTarget, input.target, manifest.name,
      manifestBytes)
    : undefined;
  const previewPath = requestedManagedRegions.length > 0 || input.retireMarkedPersona
    ? resolve(draftDir, "migration-previews", `${input.target}.md`)
    : await resolveExistingInside(draftDir, join("previews", `${input.target}.md`),
      "synthesized target preview");
  const revalidatePersonaProof = personaProofSha256 ? async () => {
    const refreshedTarget = await input.loadInstalledTarget?.(input.target);
    if (!refreshedTarget) throw new Error("Runtime persona authority disappeared during migration.");
    const refreshedManifest = await readFile(manifestPath);
    const refreshedProfile = await loadProfileManifest(manifestPath);
    const refreshedGraph = await buildResourceGraph(refreshedProfile, { baseDir: draftDir });
    const current = await desiredPersonaProofSha(input, refreshedGraph, refreshedTarget, input.target,
      refreshedProfile.name, refreshedManifest);
    if (current !== personaProofSha256) throw new Error("Runtime persona authority drifted during migration.");
  } : undefined;
  const rendered = renderManagedMarkdown({ graph, targetName: input.target }).content.trim();
  assertMarkerFreePayload(rendered, `Synthesized target ${input.target}`);
  const ownedBlock = [
    "<!-- gentle-ai-overlay:gentlesmith -->",
    "",
    rendered,
    "",
    "<!-- /gentle-ai-overlay:gentlesmith -->",
  ].join("\n");

  const current = await readFile(sourcePath);
  const inspection = inspectManagedRegionBytes(current);
  if (requestedManagedRegions.length > 0 && inspection.classification === "malformed") {
    const details = inspection.diagnostics
      .map(({ code, line, column }) => `${code} at ${line}:${column}`)
      .join(", ");
    throw new Error(
      `Orphaned gentle-ai:persona reconciliation is ambiguous: malformed managed regions (${details}).`,
    );
  }
  assertValidManagedDocument(inspection, `Target ${input.target} destination ${sourcePath}`);
  assertManagedMarkerByteMapping(current, inspection, `Target ${input.target} destination ${sourcePath}`);
  if (input.retireMarkedPersona) {
    const spans = inspection.spans.filter(({ owner, id, syntax }) =>
      owner === "gentle-ai" && id === "gentle-ai:persona" && syntax === "gentle-ai");
    if (spans.length === 0 && input.apply &&
      input.expectedPreviewSha?.toLowerCase() === sha256(current) &&
      await hasAppliedManualMarkedPersonaReceipt({ input, transactionSourcePath: destination })) {
      return { sourcePath, transactionSourcePath: destination, previewPath, current, final: current,
        changed: false, retiredSections: [], retiredManagedRegions: [], retirementPreviouslyApplied: true,
        manualMarkedPersonaSha256: input.expectedManualMarkedPersonaSha?.toLowerCase() };
    }
    if (spans.length !== 1 || spans[0]!.depth !== 0 ||
      inspection.markers.filter(({ id }) => id === "gentle-ai:persona").length !== 2) {
      throw new Error("Manual marked-persona retirement requires exactly one well-formed top-level gentle-ai:persona span.");
    }
    const span = spans[0]!;
    if (inspection.spans.some((nested) => nested !== span &&
      nested.range.utf8Start >= span.range.utf8Start &&
      nested.range.utf8End <= span.range.utf8End)) {
      throw new Error("Manual marked-persona retirement rejects a nested managed region inside the selected span.");
    }
    const selected = Buffer.from(current.subarray(span.range.utf8Start, span.range.utf8End));
    const final = removeManagedSpanBytes(current, span.range.utf8Start, span.range.utf8End);
    return { sourcePath, transactionSourcePath: destination, previewPath, current, final,
      changed: true, retiredSections: [], retiredManagedRegions: [], retirementPreviouslyApplied: false,
      manualMarkedPersonaSha256: sha256(JSON.stringify({
        contract: "gentlesmith.manual-marked-persona-retirement/v1", target: input.target,
        canonicalSourcePath: sourcePath, sourceSha256: sha256(current),
        resourceKind: "persona", markerId: "gentle-ai:persona",
        start: span.range.utf8Start, end: span.range.utf8End, selectedSha256: sha256(selected),
      })),
      manualMarkedPersonaPreview: { bytes: selected, sha256: sha256(selected) },
      operations: [{ source: current, final, intent: { kind: "manual-span-delete", selection: { kind: "managed-region", markerId: "gentle-ai:persona", start: span.range.utf8Start, end: span.range.utf8End } } }] };
  }

  const requestedNormalized = (input.retireSections ?? []).map(normalizeMarkdownH2Heading);
  if (requestedNormalized.some((heading) => !heading)) {
    throw new Error("Retirement heading must not be empty.");
  }
  if (new Set(requestedNormalized).size !== requestedNormalized.length) {
    throw new Error("Retirement headings must be unique after normalization.");
  }
  const hasRequestedHeading = findMarkdownH2ByteSections(current)
    .some(({ normalizedHeading }) => requestedNormalized.includes(normalizedHeading));
  const currentManagedSplice = spliceGentlesmithBytes(
    current,
    inspection,
    Buffer.from(ownedBlock, "utf8"),
    installedTarget.mode === "prepend" ? "prepend" : "append",
  );
  const hasRetirementProof = requestedNormalized.length === 0 || await hasAppliedRetirementReceipt({
    input,
    transactionSourcePath: destination,
    appliedSha256: input.expectedPreviewSha?.toLowerCase(),
    beforeSha256: input.expectedSourceSha?.toLowerCase(),
    manualRetirementSha256: input.expectedRetirementSha?.toLowerCase(),
    retiredSectionIntents: canonicalRetirementIntents(requestedNormalized),
  });
  const personaSpans = requestedManagedRegions.length === 0
    ? []
    : inspection.spans.filter(({ owner, id, syntax }) =>
        owner === "gentle-ai" && id === "gentle-ai:persona" && syntax === "gentle-ai"
      );
  const hasManagedRetirementProof = requestedManagedRegions.length === 0 ||
    await hasAppliedManagedRegionRetirementReceipt({
      input,
      transactionSourcePath: destination,
      appliedSha256: input.expectedPreviewSha?.toLowerCase(),
      beforeSha256: input.expectedSourceSha?.toLowerCase(),
      personaProofSha256,
      retiredManagedRegionIntents: requestedManagedRegions,
    });
  if (requestedManagedRegions.length > 0 && input.apply && personaSpans.length > 0 &&
    hasManagedRetirementProof) {
    throw new Error("Refusing migration: gentle-ai:persona was reintroduced after the reviewed retirement.");
  }
  if (requestedManagedRegions.length > 0 && input.apply &&
    personaSpans.length > 0 && sha256(current) !== input.expectedSourceSha?.toLowerCase()) {
    throw new Error("Refusing migration: reviewed source SHA-256 does not match the live instruction file.");
  }
  if (
    input.apply &&
    input.expectedPreviewSha?.toLowerCase() === sha256(current) &&
    !hasRequestedHeading &&
    (requestedManagedRegions.length > 0 || !currentManagedSplice.changed) &&
    hasRetirementProof &&
    (requestedManagedRegions.length === 0 || (personaSpans.length === 0 && hasManagedRetirementProof))
  ) {
    return {
      sourcePath,
      transactionSourcePath: destination,
      previewPath,
      current,
      final: current,
      changed: false,
      retiredSections: [],
      retiredManagedRegions: requestedManagedRegions,
      retirementPreviouslyApplied: requestedManagedRegions.length > 0,
      personaProofSha256,
      revalidatePersonaProof,
    };
  }

  if (requestedManagedRegions.length > 0 && personaSpans.length !== 1) {
    throw new Error(
      "Orphaned gentle-ai:persona reconciliation is ambiguous: expected exactly one well-formed marker span.",
    );
  }

  const managedRetired = personaSpans[0]
    ? removeManagedSpanBytes(current, personaSpans[0].range.utf8Start, personaSpans[0].range.utf8End)
    : current;
  const managedRetiredInspection = inspectManagedRegionBytes(managedRetired);
  assertValidManagedDocument(
    managedRetiredInspection,
    `Target ${input.target} managed-region retirement result`,
  );
  assertManagedMarkerByteMapping(
    managedRetired,
    managedRetiredInspection,
    `Target ${input.target} managed-region retirement result`,
  );
  if (requestedManagedRegions.length > 0) return {
    sourcePath,
    transactionSourcePath: destination,
    previewPath,
    current,
    final: managedRetired,
    changed: !managedRetired.equals(current),
    retiredSections: [],
    retiredManagedRegions: requestedManagedRegions,
    retirementPreviouslyApplied: false,
    personaProofSha256,
    revalidatePersonaProof,
  };
  const retirement = retireMarkdownH2ByteSections({
    content: managedRetired,
    requestedHeadings: input.retireSections ?? [],
    protectedRanges: [
      ...managedRetiredInspection.spans.map(({ range }) => ({ start: range.utf8Start, end: range.utf8End })),
      ...managedRetiredInspection.markers
        .filter(({ owner }) => owner === "gentle-ai" || owner === "gentlesmith")
        .map(({ range }) => ({ start: range.utf8Start, end: range.utf8End })),
    ],
  });
  const retiredBytes = retirement.content;
  const retiredInspection = inspectManagedRegionBytes(retiredBytes);
  assertValidManagedDocument(retiredInspection, `Target ${input.target} retirement result`);
  assertManagedMarkerByteMapping(
    retiredBytes,
    retiredInspection,
    `Target ${input.target} retirement result`,
  );
  const splice = spliceGentlesmithBytes(
    retiredBytes,
    retiredInspection,
    Buffer.from(ownedBlock, "utf8"),
    installedTarget.mode === "prepend" ? "prepend" : "append",
  );
  const operations: MigrationOperation[] = [];
  let intermediate = current;
  for (const section of [...retirement.retiredSections].sort((a, b) => b.start - a.start)) {
    const next = Buffer.concat([intermediate.subarray(0, section.start), intermediate.subarray(section.end)]);
    operations.push({ source: intermediate, final: next, intent: { kind: "manual-span-delete", selection: { kind: "unmarked", start: section.start, end: section.end } } });
    intermediate = next;
  }
  if (!intermediate.equals(retiredBytes)) throw new Error("H2 retirement operation composition mismatch.");
  const final = Buffer.from(splice.bytes);
  operations.push({ source: retiredBytes, final, intent: { kind: "own-managed-splice", placement: installedTarget.mode === "prepend" ? "prepend" : "append", block: Buffer.from(ownedBlock) } });
  const finalInspection = inspectManagedRegionBytes(final);
  assertValidManagedDocument(finalInspection, `Target ${input.target} migration result`);
  assertManagedMarkerByteMapping(final, finalInspection, `Target ${input.target} migration result`);
  if (finalInspection.spans.filter(({ owner }) => owner === "gentlesmith").length !== 1) {
    throw new Error(
      `Target ${input.target} migration result must contain exactly one Gentlesmith managed region.`,
    );
  }
  return {
    sourcePath,
    transactionSourcePath: destination,
    previewPath,
    current,
    final,
    changed: !final.equals(current),
    operations,
    retiredSections: retirement.retiredSections,
    retirementSha256: retirement.retiredSections.length > 0
      ? manualRetirementSha256(input.target, sourcePath, current, retirement.retiredSections)
      : undefined,
    retiredManagedRegions: requestedManagedRegions,
    retirementPreviouslyApplied: false,
    personaProofSha256,
    revalidatePersonaProof,
  };
}

function utf8Preview(bytes: Buffer): string | undefined {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return undefined; }
}

function synthesizedResult(
  target: string,
  plan: SynthesizedMigrationPlan,
): ApplyProfileMigrationResult {
  return {
    target,
    sourcePath: plan.sourcePath,
    previewPath: plan.previewPath,
    previewContent: utf8Preview(plan.final),
    previewBytes: Buffer.from(plan.final),
    previewSha256: sha256(plan.final),
    sourceSha256: sha256(plan.current),
    retirementSha256: plan.retirementSha256,
    manualMarkedPersonaSha256: plan.manualMarkedPersonaSha256,
    manualMarkedPersonaPreview: plan.manualMarkedPersonaPreview,
    retiredSectionPreviews: plan.retiredSections.map(({ heading, start, end }) => {
      const bytes = Buffer.from(plan.current.subarray(start, end));
      return { heading, bytes, sha256: sha256(bytes) };
    }),
    personaProofSha256: plan.personaProofSha256,
    retiredHeadings: plan.retiredSections.map(({ heading }) => heading),
    retiredManagedRegions: plan.retiredManagedRegions,
    applied: false,
    changed: plan.changed,
  };
}

function manualRetirementSha256(
  target: string,
  canonicalSourcePath: string,
  source: Buffer,
  sections: readonly RetiredMarkdownH2ByteSection[],
): string {
  return sha256(JSON.stringify({
    contract: "gentlesmith.manual-h2-retirement/v1",
    target,
    canonicalSourcePath,
    sourceSha256: sha256(source),
    sections: sections.map(({ normalizedHeading, start, end }) => ({
      normalizedHeading,
      start,
      end,
      sha256: sha256(source.subarray(start, end)),
    })),
  }));
}

async function persistMigrationPreview(draftDir: string, target: string, content: Uint8Array): Promise<void> {
  const directory = resolve(draftDir, "migration-previews");
  await assertNoSymlinkedAncestors(directory);
  await mkdir(directory, { recursive: true });
  await assertNoSymlinkedAncestors(directory);
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error("Migration preview directory is not a regular directory.");
  }
  assertInside(await realpath(draftDir), await realpath(directory), "migration preview directory");
  const path = resolve(directory, `${target}.md`);
  try {
    const existing = await lstat(path);
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error("Migration preview path is not a regular file.");
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  const temporary = resolve(directory, `.${target}.${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    await writeExclusive(temporary, content);
    await rename(temporary, path);
    await syncDirectory(directory);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function applyMigrationTransaction(context: {
  input: Pick<ApplyProfileMigrationInput, "target" | "runtimeHome">;
  record: MigrationPreviewRecord;
  result: ApplyProfileMigrationResult;
  sourcePath: string;
  previewPath: string;
  current: Buffer;
  preview: Buffer;
  retiredSectionIntents?: readonly string[];
  retiredManagedRegionIntents?: readonly string[];
  manualRetirementSha256?: string;
  manualMarkedPersonaSha256?: string;
  verifyWriteBoundary?: (phase: "pre" | "post") => Promise<void>;
}): Promise<ApplyProfileMigrationResult> {
  const {
    input,
    record,
    result,
    sourcePath,
    previewPath,
    current,
    preview,
    retiredSectionIntents,
    retiredManagedRegionIntents,
    manualRetirementSha256,
    manualMarkedPersonaSha256,
    verifyWriteBoundary,
  } = context;
  const transactionId = createTransactionId(input.target);
  const transactionsRoot = join(input.runtimeHome, "backups", "profile-migrations");
  await assertNoSymlinkedAncestors(transactionsRoot);
  await mkdir(transactionsRoot, { recursive: true });
  await assertNoSymlinkedAncestors(transactionsRoot);
  const transactionDir = join(transactionsRoot, transactionId);
  await mkdir(transactionDir, { mode: 0o700 });
  await syncDirectory(transactionsRoot);
  const backupPath = join(transactionDir, "before.md");
  const transactionPath = join(transactionDir, "transaction.json");
  await writeExclusive(backupPath, current);
  const sourceMode = (await stat(sourcePath)).mode;
  const transaction: MigrationTransaction = {
    schemaVersion: 1,
    id: transactionId,
    target: input.target,
    sourcePath: resolve(record.sourcePath),
    previewPath,
    backupPath,
    beforeSha256: record.sourceSha256,
    appliedSha256: sha256(preview),
    ...(result.personaProofSha256 ? { personaProofSha256: result.personaProofSha256 } : {}),
    ...(manualRetirementSha256 ? { manualRetirementSha256 } : {}),
    ...(manualMarkedPersonaSha256 ? { manualMarkedPersonaSha256 } : {}),
    ...(manualMarkedPersonaSha256 ? { manualMarkedPersonaCanonicalPath: sourcePath } : {}),
    ...(manualMarkedPersonaSha256 ? { manualMarkedPersonaIntent: "gentle-ai:persona" as const } : {}),
    createdAt: new Date().toISOString(),
    status: "prepared",
    ...(retiredSectionIntents?.length
      ? { retiredSectionIntents: [...retiredSectionIntents] }
      : {}),
    ...(retiredManagedRegionIntents?.length
      ? { retiredManagedRegionIntents: [...retiredManagedRegionIntents] }
      : {}),
  };
  await writeExclusive(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
  await syncDirectory(transactionDir);

  transaction.status = "applying";
  await atomicWriteJson(transactionPath, transaction);
  try {
    await verifyWriteBoundary?.("pre");
    await atomicReplace(sourcePath, preview, sourceMode, record.sourceSha256);
    try {
      await verifyWriteBoundary?.("post");
    } catch (error) {
      try {
        const backup = await readFile(backupPath);
        if (sha256(backup) !== transaction.beforeSha256) throw new Error("backup integrity check failed");
        await atomicReplace(sourcePath, backup, sourceMode, transaction.appliedSha256);
        transaction.status = "rolled-back";
        transaction.rolledBackAt = new Date().toISOString();
        await atomicWriteJson(transactionPath, transaction);
      } catch (restoreError) {
        throw new Error(
          `Migration boundary evidence drifted after migration and byte-exact compensation failed: ${errorMessage(restoreError)}`,
        );
      }
      throw new Error(
        `Migration boundary evidence drifted after migration; restored the byte-exact backup. Cause: ${errorMessage(error)}`,
      );
    }
  } catch (error) {
    if (sha256(await readFile(sourcePath)) === transaction.appliedSha256) {
      throw new Error(
        `Migration was written but durability confirmation failed. ` +
        `Recover with: gentlesmith coach rollback --transaction ${transactionId}. ` +
        `Cause: ${errorMessage(error)}`,
      );
    }
    throw error;
  }
  transaction.status = "applied";
  try {
    await atomicWriteJson(transactionPath, transaction);
  } catch (error) {
    throw new Error(
      `Migration was written but transaction finalization failed. ` +
      `Recover with: gentlesmith coach rollback --transaction ${transactionId}. ` +
      `Cause: ${errorMessage(error)}`,
    );
  }

  return {
    ...result,
    applied: true,
    transactionId,
    backupPath,
  };
}

async function assertTrustedInstalledTarget(
  input: ApplyProfileMigrationInput,
  target: InstalledMigrationTarget,
): Promise<void> {
  const expectedPath = resolve(
    input.runtimeHome,
    "targets",
    `${input.target}.yaml`,
  );
  if (target.name !== input.target || resolve(target.path) !== expectedPath) {
    throw new Error(`Installed target ${input.target} was not loaded from the trusted runtime.`);
  }
  const runtimeHome = await realpath(resolve(input.runtimeHome));
  const targetRootPath = resolve(input.runtimeHome, "targets");
  const targetRootStat = await lstat(targetRootPath);
  if (!targetRootStat.isDirectory() || targetRootStat.isSymbolicLink()) {
    throw new Error(`Installed target ${input.target} was not loaded from the trusted runtime.`);
  }
  const targetRoot = await realpath(targetRootPath);
  assertInside(runtimeHome, targetRoot, "installed target root");
  const targetStat = await lstat(expectedPath);
  if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
    throw new Error(`Installed target ${input.target} is not a trusted regular file.`);
  }
  const targetPath = await realpath(expectedPath);
  assertInside(runtimeHome, targetPath, "installed target config");
  assertInside(targetRoot, targetPath, "installed target config");
}

function resolveHomeDestination(destination: string, homeDir: string): string {
  if (typeof destination !== "string" || destination.length === 0) {
    throw new Error("Installed target destination must be a non-empty path.");
  }
  const home = resolve(homeDir);
  for (const token of ["${HOME}", "$HOME", "~"]) {
    if (destination === token) return home;
    if (destination.startsWith(`${token}/`) || destination.startsWith(`${token}\\`)) {
      return resolve(home, destination.slice(token.length + 1));
    }
  }
  if (!isAbsolute(destination)) {
    throw new Error("Synthesized migration requires an absolute or home-relative target destination.");
  }
  return resolve(destination);
}

async function authorizeSynthesizedMigration(
  input: ApplyProfileMigrationInput,
  sourcePath: string,
  retiredSections: readonly RetiredMarkdownH2ByteSection[] = [],
  retiredManagedRegions: readonly string[] = [],
  manualOnly = false,
): Promise<{ revalidate: (phase: "pre" | "post") => Promise<void>; evidence: readonly OwnershipEvidenceBatch[] }> {
  const identity = (lexicalPath: string): FilesystemIdentityInput => ({
    lexicalPath,
    home: input.homeDir,
    cwd: process.cwd(),
    caseMode: "unknown",
  });
  const destinationIdentity = identity(sourcePath);
  const geminiIdentity = identity(join(input.homeDir, ".gemini", "GEMINI.md"));
  const [gentleAiProvider, synapticProvider] = createLocalManagerOwnershipEvidenceProviders({
    home: input.homeDir,
    carriers: [
      { targetId: "codex", identityInput: identity(join(input.homeDir, ".codex", "AGENTS.md")) },
      { targetId: "claude-code", identityInput: identity(join(input.homeDir, ".claude", "CLAUDE.md")) },
      { targetId: "gemini-cli", identityInput: geminiIdentity },
      { targetId: "antigravity", identityInput: geminiIdentity },
    ],
    gentleAiVersionObserver: input.gentleAiVersionObserver ?? createGentleAiVersionObserver({
      path: process.env.PATH ?? "",
      cwd: process.cwd(),
    }),
    gentleAiCompatibilityDecision: input.gentleAiCompatibilityDecision,
    supportedGentleAiVersions: SUPPORTED_GENTLE_AI_VERSIONS, fileScopedGentleAiVersions: FILE_SCOPED_GENTLE_AI_VERSIONS,
    synapticCarrierInputs: [destinationIdentity],
    observedAt: "1970-01-01T00:00:00.000Z",
  });
  const operation = {
    operationId: `profile-migration:${input.target}`,
    claims: [{
      identityInput: destinationIdentity,
      claim: {
        claimId: `profile-migration:${input.target}:destination`,
        ownerId: "gentlesmith",
        resourceId: "pending",
        ancestorResourceIds: [],
        mode: "managed-region" as const,
        regionId: "gentlesmith:document",
      },
    }, ...retiredSections.map((section) => ({
      identityInput: destinationIdentity,
      claim: {
        claimId: `profile-migration:${input.target}:retire:${section.normalizedHeading}`,
        ownerId: "gentlesmith",
        resourceId: "pending",
        ancestorResourceIds: [],
        mode: "managed-region" as const,
        regionId: `gentlesmith:retired-section:${section.normalizedHeading.replace(/\s+/g, "-")}`,
      },
    }))],
  };
  let preflightGentleAiProvider = gentleAiProvider;
  if (retiredManagedRegions.length > 0) {
    const managerSnapshot = await gentleAiProvider.collect();
    assertOrphanedGentleAiPersonaBatch(managerSnapshot, sourcePath);
    preflightGentleAiProvider = {
      providerId: gentleAiProvider.providerId,
      collect: async () => managerSnapshot,
      revalidate: (previous) => gentleAiProvider.revalidate(previous),
    };
  }
  const ports = {
    filesystem: {
      inspect: inspectFilesystemIdentity,
      revalidate: revalidateFilesystemIdentity,
    },
    evidenceProviders: [preflightGentleAiProvider, synapticProvider],
  };
  const prepared = await prepareOwnershipPreflight(manualOnly ? { ...operation, claims: [] } : operation, ports);
  if (!prepared.prepared) {
    const blocks = prepared.diagnostics
      .filter(({ severity }) => severity === "block")
      .map(({ code }) => code);
    throw new Error(`ownership preflight blocked: ${blocks.join(", ")}`);
  }
  if (retiredManagedRegions.length > 0) {
    assertOrphanedGentleAiPersonaEvidence(prepared.prepared.evidence, prepared.prepared.claims, sourcePath);
  }
  const revalidate = async (phase: "pre" | "post") => {
    if (phase === "post" && retiredManagedRegions.length > 0) {
      const previous = prepared.prepared!.evidence.find(({ providerId }) => providerId === "local:gentle-ai")!;
      const current = await gentleAiProvider.revalidate(previous);
      const stableSources = (batch: typeof previous) => batch.sources
        .filter(({ path }) => resolve(path) !== resolve(sourcePath))
        .map(({ path, sha256, identityKey }) => ({ path, sha256, identityKey }));
      if (current.state !== previous.state || current.providerVersion !== previous.providerVersion ||
        JSON.stringify(stableSources(current)) !== JSON.stringify(stableSources(previous))) {
        throw new Error("Orphaned gentle-ai:persona manager evidence drifted after replacement.");
      }
      return;
    }
    const result = await revalidateOwnershipPreflight(prepared.prepared!, ports);
    if (!result.valid) throw new Error(
      `${retiredManagedRegions.length > 0 ? "Orphaned gentle-ai:persona reconciliation is ambiguous: " : ""}` +
      `ownership preflight drifted before write: ${result.diagnostics.map(({ code }) => code).join(", ")}`,
    );
  };
  await revalidate("pre");
  return { revalidate, evidence: prepared.prepared.evidence };
}

function assertOrphanedGentleAiPersonaBatch(
  manager: import("../domain/ownership").OwnershipEvidenceBatch,
  sourcePath: string,
): void {
  if (manager.diagnostics.some(({ code }) => code === "gentle-ai-persona-contract-unverified")) {
    throw new Error(
      "Orphaned gentle-ai:persona reconciliation is ambiguous: installed Gentle AI behavior contract is unverified or unsupported.",
    );
  }
  const destinationSources = manager.sources.filter(({ path }) => resolve(path) === resolve(sourcePath));
  const destinationResourceId = destinationSources.length === 1 ? destinationSources[0]!.identityKey : undefined;
  const orphanedClaims = manager.claims.filter((claim) =>
    claim.ownerId === "gentle-ai" &&
    claim.mode === "managed-region" &&
    claim.regionId === "gentle-ai:persona" &&
    claim.resourceId === destinationResourceId
  );
  const orphanedDiagnostics = manager.diagnostics.filter(({ code, sourcePath: path }) =>
    code === "gentle-ai-persona-orphaned" && resolve(path ?? "") === resolve(sourcePath)
  );
  if (
    manager.providerId !== "local:gentle-ai" ||
    manager.state !== "verified" ||
    orphanedClaims.length !== 1 ||
    orphanedDiagnostics.length !== 1
  ) {
    throw new Error(
      "Orphaned gentle-ai:persona reconciliation is ambiguous: verified manager ownership and custom state were not jointly proven.",
    );
  }
}

function assertOrphanedGentleAiPersonaEvidence(
  evidence: readonly import("../domain/ownership").OwnershipEvidenceBatch[],
  claims: readonly import("../domain/ownership").OwnershipClaim[],
  sourcePath: string,
): void {
  const manager = evidence.filter(({ providerId }) => providerId === "local:gentle-ai");
  const destination = claims.find(({ claimId }) => claimId === "profile-migration:claude:destination");
  const orphanedClaims = manager.flatMap(({ claims: batchClaims }) => batchClaims).filter((claim) =>
    claim.ownerId === "gentle-ai" &&
    claim.mode === "managed-region" &&
    claim.regionId === "gentle-ai:persona" &&
    claim.resourceId === destination?.resourceId
  );
  const orphanedDiagnostics = manager.flatMap(({ diagnostics }) => diagnostics).filter(({ code, sourcePath: path }) =>
    code === "gentle-ai-persona-orphaned" && resolve(path ?? "") === resolve(sourcePath)
  );
  if (
    manager.length !== 1 ||
    manager[0]!.state !== "verified" ||
    !destination ||
    orphanedClaims.length !== 1 ||
    orphanedDiagnostics.length !== 1
  ) {
    throw new Error(
      "Orphaned gentle-ai:persona reconciliation is ambiguous: verified manager ownership and custom state were not jointly proven.",
    );
  }
}

function assertValidManagedDocument(
  inspection: ReturnType<typeof inspectManagedRegions>,
  context: string,
): void {
  if (inspection.classification !== "malformed") return;
  const details = inspection.diagnostics
    .map(({ code, line, column }) => `${code} at ${line}:${column}`)
    .join(", ");
  throw new Error(`${context} contains malformed managed regions: ${details}`);
}

function assertManagedMarkerByteMapping(
  source: Buffer,
  inspection: ReturnType<typeof inspectManagedRegions>,
  context: string,
): void {
  for (const marker of inspection.markers) {
    const actual = source.subarray(marker.range.utf8Start, marker.range.utf8End);
    if (!actual.equals(Buffer.from(marker.raw, "utf8"))) {
      throw new Error(
        `${context} contains unsupported malformed encoding around managed markers; ` +
        "exact byte offsets cannot be proven.",
      );
    }
  }
}

async function hasAppliedRetirementReceipt(input: {
  input: ApplyProfileMigrationInput;
  transactionSourcePath: string;
  appliedSha256?: string;
  beforeSha256?: string;
  manualRetirementSha256?: string;
  retiredSectionIntents: readonly string[];
}): Promise<boolean> {
  if (!input.appliedSha256 || !input.beforeSha256 || !input.manualRetirementSha256 ||
    input.retiredSectionIntents.length === 0) return false;
  const transactionsRoot = join(input.input.runtimeHome, "backups", "profile-migrations");
  let entries;
  try {
    await assertNoSymlinkedAncestors(transactionsRoot);
    const rootStat = await lstat(transactionsRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    entries = await readdir(transactionsRoot, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }

  const expectedIntents = canonicalRetirementIntents(input.retiredSectionIntents);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const transactionPath = join(transactionsRoot, entry.name, "transaction.json");
    let transaction: MigrationTransaction;
    try {
      const transactionStat = await lstat(transactionPath);
      if (!transactionStat.isFile() || transactionStat.isSymbolicLink()) continue;
      transaction = JSON.parse(await readFile(transactionPath, "utf8")) as MigrationTransaction;
    } catch (error) {
      if (isNotFound(error) || error instanceof SyntaxError) continue;
      throw error;
    }
    if (
      transaction.schemaVersion === 1 &&
      transaction.id === entry.name &&
      transaction.status === "applied" &&
      transaction.target === input.input.target &&
      resolve(transaction.sourcePath) === resolve(input.transactionSourcePath) &&
      transaction.appliedSha256 === input.appliedSha256 &&
      transaction.beforeSha256 === input.beforeSha256 &&
      transaction.manualRetirementSha256 === input.manualRetirementSha256 &&
      Array.isArray(transaction.retiredSectionIntents) &&
      transaction.retiredSectionIntents.every((item) => typeof item === "string") &&
      JSON.stringify(canonicalRetirementIntents(transaction.retiredSectionIntents)) ===
        JSON.stringify(expectedIntents)
    ) {
      return true;
    }
  }
  return false;
}

function canonicalRetirementIntents(headings: readonly string[]): string[] {
  return [...headings].sort((left, right) => left.localeCompare(right));
}

async function hasAppliedManualMarkedPersonaReceipt(context: {
  input: Pick<ApplyProfileMigrationInput, "target" | "runtimeHome" | "expectedPreviewSha" |
    "expectedSourceSha" | "expectedManualMarkedPersonaSha">;
  transactionSourcePath: string;
}): Promise<boolean> {
  const { input, transactionSourcePath } = context;
  if (!input.expectedPreviewSha || !input.expectedSourceSha || !input.expectedManualMarkedPersonaSha) return false;
  const root = join(input.runtimeHome, "backups", "profile-migrations");
  let entries;
  try {
    await assertNoSymlinkedAncestors(root);
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const path = join(root, entry.name, "transaction.json");
    let receipt: MigrationTransaction;
    try {
      const fileStat = await lstat(path);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;
      receipt = JSON.parse(await readFile(path, "utf8")) as MigrationTransaction;
    } catch (error) {
      if (isNotFound(error) || error instanceof SyntaxError) continue;
      throw error;
    }
    if (receipt.schemaVersion === 1 && receipt.id === entry.name && receipt.status === "applied" &&
      receipt.target === input.target && resolve(receipt.sourcePath) === resolve(transactionSourcePath) &&
      receipt.manualMarkedPersonaCanonicalPath === await realpath(transactionSourcePath) &&
      receipt.manualMarkedPersonaIntent === "gentle-ai:persona" &&
      receipt.beforeSha256 === input.expectedSourceSha.toLowerCase() &&
      receipt.appliedSha256 === input.expectedPreviewSha.toLowerCase() &&
      receipt.manualMarkedPersonaSha256 === input.expectedManualMarkedPersonaSha.toLowerCase() &&
      !receipt.retiredManagedRegionIntents?.length) return true;
  }
  return false;
}

function canonicalManagedRegionIntents(regionIds: readonly string[]): string[] {
  return [...regionIds].sort((left, right) => left.localeCompare(right));
}

async function desiredPersonaProofSha(
  input: ApplyProfileMigrationInput,
  graph: Awaited<ReturnType<typeof buildResourceGraph>>,
  targetSpec: InstalledMigrationTarget,
  target: string,
  profileName: string,
  manifestBytes: Uint8Array,
): Promise<string> {
  const declarations = graph.nodes.filter((node) => node.artifact.tags?.includes("persona") === true);
  if (declarations.length !== 1) {
    throw new Error(
      `Orphaned gentle-ai:persona reconciliation is ambiguous: target ${target} must declare exactly one persona-tagged artifact.`,
    );
  }
  const node = declarations[0]!;
  if (node.exposure !== "embed" || node.artifact.type !== "context" || node.body.trim().length === 0) {
    throw new Error(`Orphaned gentle-ai:persona reconciliation is ambiguous: target ${target} has no valid active persona.`);
  }
  const authority = await runtimePersonaAuthority(input, targetSpec, node.body);
  const manifest = await proofFile(resolve(input.draftDir, "gentlesmith.profile.yaml"),
    resolve(input.draftDir), "draft manifest");
  if (manifest.sha256 !== sha256(manifestBytes)) throw new Error("Draft manifest drifted while being verified.");
  return sha256(Buffer.from(canonicalJson({
    schemaVersion: 1, authority: "runtime-profile-fragment", sourceRef: "persona/jarvis",
    artifactRef: node.ref, artifactId: node.id, type: node.artifact.type,
    exposure: node.exposure, tags: [...(node.artifact.tags ?? [])].sort(),
    bodySha256: sha256(normalizedBody(node.body)), target, profileName,
    manifest: withoutContent(manifest), ...authority,
  }), "utf8"));
}

async function runtimePersonaAuthority(
  input: ApplyProfileMigrationInput,
  loaded: InstalledMigrationTarget,
  draftBody: string,
): Promise<Record<string, unknown>> {
  if (input.target !== "claude" || !input.packageRoot) {
    throw new Error("Orphaned persona authority requires Claude and a trusted package root.");
  }
  await assertTrustedInstalledTarget(input, loaded);
  const target = await proofFile(loaded.path, resolve(input.runtimeHome, "targets"), "installed target");
  const targetValue = record(parseYAML(target.content), "installed target");
  if (targetValue.enabled !== undefined && typeof targetValue.enabled !== "boolean") {
    throw new Error("Installed target enabled must be boolean when present.");
  }
  for (const [key, expected] of Object.entries({
    agent: "claude", profile: loaded.profile, destination: loaded.destination,
    mode: loaded.mode, enabled: loaded.enabled ?? true,
  })) if ((key === "enabled" ? targetValue[key] ?? true : targetValue[key]) !== expected) {
    throw new Error(`Installed target ${key} does not match trusted runtime state.`);
  }
  if (loaded.mode !== "prepend") {
    throw new Error("Installed Claude target must use prepend mode.");
  }

  const profilePath = resolve(input.runtimeHome, "profiles", `${loaded.profile}.yaml`);
  const profile = await proofFile(profilePath, resolve(input.runtimeHome, "profiles"), "runtime profile");
  const profileValue = record(parseYAML(profile.content), "runtime profile");
  if (profileValue.name !== loaded.profile || !Array.isArray(profileValue.include) ||
    !profileValue.include.every((ref) => typeof ref === "string")) {
    throw new Error("Runtime profile name/include does not match the installed target.");
  }
  const exactRefs = profileValue.include.filter((ref) => ref === "persona/jarvis");
  if (exactRefs.length !== 1) throw new Error("Runtime profile must include exact persona/jarvis once.");

  let managerState;
  try {
    managerState = await proofFile(resolve(input.homeDir, ".gentle-ai", "state.json"),
      resolve(input.homeDir, ".gentle-ai"), "Gentle AI manager state");
  } catch {
    throw new Error("Orphaned gentle-ai:persona reconciliation is ambiguous: trusted manager state is unavailable.");
  }
  const managerStateValue = parseGentleAiState(managerState.content);
  if (managerStateValue?.persona !== "custom"
    || !managerStateValue.installedAgents.includes("claude-code")) {
    throw new Error("Orphaned gentle-ai:persona reconciliation is ambiguous: trusted manager state does not declare Claude persona custom.");
  }

  const localRoot = resolve(input.runtimeHome, "fragments-local");
  const localPath = resolve(localRoot, "persona", "jarvis.md");
  const localExists = await lstat(localPath).then(() => true, (error) => {
    if (isNotFound(error)) return false;
    throw error;
  });
  const fragmentRoot = localExists ? localRoot : resolve(input.packageRoot, "fragments");
  const fragment = await proofFile(resolve(fragmentRoot, "persona", "jarvis.md"), fragmentRoot,
    localExists ? "local persona fragment" : "packaged persona fragment");
  if (normalizedBody(fragment.content) !== normalizedBody(draftBody)) {
    throw new Error("Orphaned gentle-ai:persona reconciliation is ambiguous: draft persona body does not match the independently selected runtime fragment.");
  }
  return {
    targetSpec: withoutContent(target), runtimeProfile: { ...withoutContent(profile), name: loaded.profile },
    managerContract: { managerId: "gentle-ai", target: "claude", resourceKind: "persona",
      state: withoutContent(managerState), persona: "custom" },
    fragment: { ...withoutContent(fragment), kind: localExists ? "local" : "package",
      bodySha256: sha256(normalizedBody(fragment.content)) },
  };
}

async function proofFile(path: string, root: string, label: string) {
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error(`${label} root must be a regular directory.`);
  const lexicalRoot = resolve(root);
  const lexical = resolve(path);
  assertInside(lexicalRoot, lexical, label);
  const before = await lstat(lexical);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error(`${label} must be a regular contained file.`);
  const rootPath = await realpath(root);
  const canonicalPath = await realpath(lexical);
  assertInside(rootPath, canonicalPath, label);
  const bytes = await readFile(canonicalPath);
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label} must contain valid UTF-8.`);
  }
  const after = await lstat(canonicalPath);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs) throw new Error(`${label} drifted while being verified.`);
  return { path: canonicalPath, identity: `${after.dev}:${after.ino}`, sha256: sha256(bytes), content };
}

function withoutContent(value: { content: string; [key: string]: unknown }) {
  const { content: _, ...rest } = value;
  return rest;
}

function normalizedBody(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be a mapping.`);
  return value as Record<string, unknown>;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

function removeManagedSpanBytes(source: Buffer, start: number, end: number): Buffer {
  if (start < 0 || end <= start || end > source.byteLength) {
    throw new Error("Orphaned gentle-ai:persona reconciliation has an invalid marker byte span.");
  }
  return Buffer.concat([source.subarray(0, start), source.subarray(end)]);
}

function assertPrecomputedPreviewDoesNotRetireExternalPersona(
  current: Buffer,
  preview: Buffer,
): void {
  const before = inspectManagedRegions(current.toString("utf8"));
  const after = inspectManagedRegions(preview.toString("utf8"));
  const count = (inspection: ReturnType<typeof inspectManagedRegions>) =>
    inspection.spans.filter(({ owner, id, syntax }) =>
      owner === "gentle-ai" && id === "gentle-ai:persona" && syntax === "gentle-ai"
    ).length;
  if (count(before) > count(after)) {
    throw new Error(
      "Legacy precomputed migration cannot retire external gentle-ai:persona; use the synthesized orphaned-region reconciliation path.",
    );
  }
}

async function hasAppliedManagedRegionRetirementReceipt(input: {
  input: ApplyProfileMigrationInput;
  transactionSourcePath: string;
  appliedSha256?: string;
  beforeSha256?: string;
  personaProofSha256?: string;
  retiredManagedRegionIntents: readonly string[];
}): Promise<boolean> {
  if (!input.appliedSha256 || !input.beforeSha256 || input.retiredManagedRegionIntents.length === 0) return false;
  const transactionsRoot = join(input.input.runtimeHome, "backups", "profile-migrations");
  let entries;
  try {
    await assertNoSymlinkedAncestors(transactionsRoot);
    const rootStat = await lstat(transactionsRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    entries = await readdir(transactionsRoot, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }

  const expectedIntents = canonicalManagedRegionIntents(input.retiredManagedRegionIntents);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const transactionPath = join(transactionsRoot, entry.name, "transaction.json");
    let transaction: MigrationTransaction;
    try {
      const transactionStat = await lstat(transactionPath);
      if (!transactionStat.isFile() || transactionStat.isSymbolicLink()) continue;
      transaction = JSON.parse(await readFile(transactionPath, "utf8")) as MigrationTransaction;
    } catch (error) {
      if (isNotFound(error) || error instanceof SyntaxError) continue;
      throw error;
    }
    if (
      transaction.schemaVersion === 1 &&
      transaction.id === entry.name &&
      transaction.status === "applied" &&
      transaction.target === input.input.target &&
      resolve(transaction.sourcePath) === resolve(input.transactionSourcePath) &&
      transaction.appliedSha256 === input.appliedSha256 &&
      transaction.beforeSha256 === input.beforeSha256 &&
      transaction.personaProofSha256 === input.personaProofSha256 &&
      Array.isArray(transaction.retiredManagedRegionIntents) &&
      transaction.retiredManagedRegionIntents.every((item) => typeof item === "string") &&
      JSON.stringify(canonicalManagedRegionIntents(transaction.retiredManagedRegionIntents)) ===
        JSON.stringify(expectedIntents)
    ) {
      return true;
    }
  }
  return false;
}

export async function rollbackProfileMigration(
  input: RollbackProfileMigrationInput,
): Promise<RollbackProfileMigrationResult> {
  requireSafeName(input.transactionId, "transaction id");
  const completed = /^coach-([a-zA-Z0-9][a-zA-Z0-9_-]*)-([a-f0-9]{64})$/.exec(input.transactionId);
  if (completed) {
    const restored = await rollbackCompletedProfileV1Transaction(input.runtimeHome, completed[1]!, completed[2]!, input.apply,
      async path => { await assertLexicalInstructionPath(completed[1]!, input.homeDir, path); await assertRecognizedInstructionPath(completed[1]!, input.homeDir, await realpath(path)); });
    await assertLexicalInstructionPath(completed[1]!, input.homeDir, restored.destination);
    return { transactionId: input.transactionId, target: completed[1]!, sourcePath: restored.destination, backupPath: restored.backupPath, rolledBack: input.apply };
  }
  const transactionsRoot = join(input.runtimeHome, "backups", "profile-migrations");
  const transactionPath = await resolveExistingInside(
    await realpath(transactionsRoot),
    join(input.transactionId, "transaction.json"),
    "migration transaction",
  );
  const transaction = JSON.parse(
    await readFile(transactionPath, "utf8"),
  ) as MigrationTransaction;
  if (transaction.id !== input.transactionId || transaction.schemaVersion !== 1) {
    throw new Error(`Invalid migration transaction: ${input.transactionId}.`);
  }
  if (transaction.status === "rolled-back") {
    throw new Error(`Migration transaction ${input.transactionId} was already rolled back.`);
  }

  await assertLexicalInstructionPath(
    transaction.target,
    input.homeDir,
    transaction.sourcePath,
  );
  const sourcePath = await resolveExistingInside(
    await realpath(resolve(input.homeDir)),
    transaction.sourcePath,
    "live instruction path",
  );
  if (transaction.manualMarkedPersonaSha256 &&
    transaction.manualMarkedPersonaCanonicalPath !== sourcePath) {
    throw new Error("Refusing rollback: canonical manual persona target changed since apply.");
  }
  const transactionDir = dirname(transactionPath);
  const backupPath = await resolveExistingInside(
    transactionDir,
    "before.md",
    "migration backup",
  );
  await assertRecognizedInstructionPath(transaction.target, input.homeDir, sourcePath);
  const releaseLock = input.apply
    ? await acquireMigrationLock(input.runtimeHome, sourcePath)
    : undefined;
  try {
    const current = await readFile(sourcePath);
    if (
      transaction.status === "rolling-back" &&
      sha256(current) === transaction.beforeSha256
    ) {
      if (input.apply) {
        transaction.status = "rolled-back";
        transaction.rolledBackAt ??= new Date().toISOString();
        await atomicWriteJson(transactionPath, transaction);
      }
      return {
        transactionId: input.transactionId,
        target: transaction.target,
        sourcePath,
        backupPath,
        rolledBack: true,
      };
    }
    if (
      transaction.status === "applying" &&
      sha256(current) === transaction.beforeSha256
    ) {
      throw new Error(
        `Migration transaction ${input.transactionId} did not modify the live file.`,
      );
    }
    if (sha256(current) !== transaction.appliedSha256) {
      throw new Error(
        `Refusing rollback: ${sourcePath} changed since this migration was applied.`,
      );
    }
    const backup = await readFile(backupPath);
    if (sha256(backup) !== transaction.beforeSha256) {
      throw new Error(`Refusing rollback: backup integrity check failed for ${input.transactionId}.`);
    }

    const result: RollbackProfileMigrationResult = {
      transactionId: input.transactionId,
      target: transaction.target,
      sourcePath,
      backupPath,
      rolledBack: false,
    };
    if (!input.apply) return result;

    transaction.status = "rolling-back";
    await atomicWriteJson(transactionPath, transaction);
    try {
      await atomicReplace(
        sourcePath,
        backup,
        (await stat(sourcePath)).mode,
        transaction.appliedSha256,
      );
    } catch (error) {
      if (sha256(await readFile(sourcePath)) === transaction.beforeSha256) {
        throw new Error(
          `Rollback restored the file but durability confirmation failed. ` +
          `Re-run: gentlesmith coach rollback --transaction ${input.transactionId} --apply. ` +
          `Cause: ${errorMessage(error)}`,
        );
      }
      throw error;
    }
    transaction.status = "rolled-back";
    transaction.rolledBackAt = new Date().toISOString();
    await atomicWriteJson(transactionPath, transaction);
    return { ...result, rolledBack: true };
  } finally {
    await releaseLock?.();
  }
}

async function atomicReplace(
  path: string,
  content: Uint8Array,
  mode: number,
  expectedSha256: string,
): Promise<void> {
  const pathStat = await lstat(path);
  if (!pathStat.isFile()) throw new Error(`Refusing to replace non-file path: ${path}`);
  const tempPath = join(dirname(path), `.${process.pid}-${crypto.randomUUID()}.gentlesmith.tmp`);
  try {
    const handle = await open(tempPath, "wx", mode);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (sha256(await readFile(path)) !== expectedSha256) {
      throw new Error(`Refusing write: ${path} changed while preparing the transaction.`);
    }
    await rename(tempPath, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const tempPath = `${path}.${process.pid}-${crypto.randomUUID()}.tmp`;
  try {
    await writeExclusive(tempPath, `${JSON.stringify(value, null, 2)}\n`);
    await rename(tempPath, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

// Backups and transaction records hold private instruction bytes, so they are owner-only.
async function writeExclusive(path: string, content: string | Uint8Array): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function resolveExistingInside(root: string, path: string, label: string): Promise<string> {
  const rootPath = resolve(root);
  const candidate = resolve(rootPath, path);
  const resolvedRoot = await realpath(rootPath);
  const resolved = await realpath(candidate);
  assertInside(resolvedRoot, resolved, label);
  return resolved;
}

function assertInside(root: string, candidate: string, label: string): void {
  const relation = relative(root, candidate);
  if (relation === ".." || relation.split(/[\\/]+/)[0] === ".." || isAbsolute(relation)) {
    throw new Error(`${label} must remain inside ${root}.`);
  }
}

function requireSafeName(value: string, label: string): void {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(value)) {
    throw new Error(`${label} must be a portable name without path separators.`);
  }
}

async function assertRecognizedInstructionPath(
  target: string,
  homeDir: string,
  sourcePath: string,
): Promise<void> {
  const relativePaths: Record<string, string[]> = {
    claude: [".claude/CLAUDE.md", ".claude/AGENTS.md"],
    codex: [".codex/AGENTS.md", ".codex/agents.md"],
    gemini: [".gemini/GEMINI.md", ".gemini/AGENTS.md"],
    opencode: [".config/opencode/AGENTS.md"],
  };
  const candidates = relativePaths[target];
  if (!candidates) {
    throw new Error(`No recognized instruction paths are defined for target ${target}.`);
  }
  const recognized = new Set<string>();
  for (const candidate of candidates) {
    try {
      recognized.add(await realpath(join(homeDir, candidate)));
    } catch {
      // Missing aliases are allowed; the resolved source still has to match one that exists.
    }
  }
  if (!recognized.has(sourcePath)) {
    throw new Error(`${sourcePath} is not a recognized ${target} instruction file.`);
  }
}

async function assertLexicalInstructionPath(
  target: string,
  homeDir: string,
  sourcePath: string,
): Promise<void> {
  assertInside(resolve(homeDir), resolve(sourcePath), "live instruction path");
  const relativePaths: Record<string, string[]> = {
    claude: [".claude/CLAUDE.md", ".claude/AGENTS.md"],
    codex: [".codex/AGENTS.md", ".codex/agents.md"],
    gemini: [".gemini/GEMINI.md", ".gemini/AGENTS.md"],
    opencode: [".config/opencode/AGENTS.md"],
  };
  const candidates = relativePaths[target]?.map((path) => resolve(homeDir, path));
  if (!candidates?.includes(resolve(sourcePath))) {
    throw new Error(`${sourcePath} is not a recognized ${target} instruction file.`);
  }
  if ((await lstat(resolve(sourcePath))).isSymbolicLink()) {
    throw new Error(`Refusing symlinked ${target} instruction file: ${sourcePath}`);
  }
}

async function assertNoSymlinkedAncestors(path: string): Promise<void> {
  let current = resolve(path);
  while (true) {
    try {
      if ((await lstat(current)).isSymbolicLink() && !isTrustedSystemAlias(current)) {
        throw new Error(`Refusing symlinked transaction path: ${current}`);
      }
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

async function acquireMigrationLock(
  runtimeHome: string,
  sourcePath: string,
): Promise<() => Promise<void>> {
  const lockRoot = join(runtimeHome, "locks", "profile-migrations");
  await assertNoSymlinkedAncestors(lockRoot);
  await mkdir(lockRoot, { recursive: true });
  await assertNoSymlinkedAncestors(lockRoot);
  const lockPath = join(lockRoot, `${sha256(sourcePath)}.lock`);
  let handle;
  try {
    handle = await open(lockPath, "wx");
  } catch (error) {
    if (isAlreadyExists(error)) {
      throw new Error(`A migration is already in progress for ${sourcePath}.`);
    }
    throw error;
  }
  await handle.writeFile(`${process.pid}\n`);
  await handle.sync();
  await syncDirectory(lockRoot);
  return async () => {
    await handle.close();
    await rm(lockPath, { force: true });
    await syncDirectory(lockRoot);
  };
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isTrustedSystemAlias(path: string): boolean {
  return process.platform === "darwin" && (path === "/var" || path === "/tmp");
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "ENOENT");
}

function isAlreadyExists(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "EEXIST");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createTransactionId(target: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${timestamp}-${target}-${crypto.randomUUID().slice(0, 8)}`;
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}
