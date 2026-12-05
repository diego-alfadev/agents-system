import { describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyProfileMigration,
  rollbackProfileMigration,
} from "../src/application/profile-migration";
import { createTargetDefinition } from "../src/application/target-registration";
import type { GentleAiVersionObservation } from "../src/adapters/local-manager-ownership-evidence";

describe("profile migration transactions", () => {
  test("manually removes only a selected Claude persona span with preview-bound receipt and rollback", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith manual;$ -"));
    const homeDir = join(root, "home");
    const runtimeHome = join(root, "runtime");
    const draftDir = join(root, "draft");
    const sourcePath = join(homeDir, ".claude", "CLAUDE.md");
    const span = "<!-- gentle-ai:persona -->\nExternal wording.\n<!-- /gentle-ai:persona -->";
    const original = Buffer.from(`\uFEFFForeign prefix.  \n${span}\nForeign suffix.  \n`);
    try {
      await writeStructuredPersonaMigrationDraft(draftDir, "claude", undefined, "assessment-synthesis");
      await writeInstalledTarget(runtimeHome, "claude", sourcePath, "local-owner");
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await Bun.write(sourcePath, original);
      const input = { draftDir, target: "claude", runtimeHome, homeDir,
        retireMarkedPersona: "gentle-ai:persona",
        loadInstalledTarget: trustedTargetLoader(runtimeHome, sourcePath, "local-owner") } as const;
      const preview = await applyProfileMigration({ ...input, apply: false });
      expect(preview.retiredManagedRegions).toEqual([]);
      expect(preview.manualMarkedPersonaSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(preview.sourceSha256).toBe(sha256(original));
      expect(preview.previewBytes).toEqual(Buffer.concat([
        original.subarray(0, original.indexOf(Buffer.from(span))),
        original.subarray(original.indexOf(Buffer.from(span)) + Buffer.byteLength(span)),
      ]));
      expect(await readFile(preview.previewPath)).toEqual(Buffer.from(preview.previewBytes!));
      const cliPreview = runCoach(homeDir, runtimeHome, "migrate", "--from", draftDir,
        "--target", "claude", "--retire-marked-persona", "gentle-ai:persona");
      expect([cliPreview.exitCode, cliPreview.stderr.toString()]).toEqual([0, ""]);
      expect(cliPreview.stdout.toString()).toContain("no manager ownership claim");
      expect(cliPreview.stdout.toString()).toContain("may recreate this region");
      expect(cliPreview.stdout.toString()).toContain(`--confirm-marked-persona-sha ${preview.manualMarkedPersonaSha256}`);
      expect(cliPreview.stdout.toString()).not.toContain("--retire-orphaned-region");
      expect(cliPreview.stdout.toString().replaceAll("/private/var/", "/var/"))
        .toContain(`--from '${draftDir}' --target 'claude' --apply`);
      await expect(applyProfileMigration({ ...input, apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256, expectedSourceSha: preview.sourceSha256,
      })).rejects.toThrow("--confirm-marked-persona-sha is required");
      let confirmed = { ...input, apply: true, expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        expectedSourceSha: preview.sourceSha256,
        expectedManualMarkedPersonaSha: preview.manualMarkedPersonaSha256 } as const;
      await Bun.write(preview.previewPath, "tampered preview\n");
      await expect(applyProfileMigration(confirmed)).rejects.toThrow("stored final-document preview");
      await Bun.write(preview.previewPath, preview.previewBytes!);
      await Bun.write(sourcePath, Buffer.from(original.toString().replace("External wording.", "Changed wording.")));
      await expect(applyProfileMigration(confirmed)).rejects.toThrow("reviewed source SHA-256");
      await Bun.write(sourcePath, original);
      const refreshed = await applyProfileMigration({ ...input, apply: false });
      confirmed = { ...confirmed, expectedOperationSha: refreshed.operationSha256 };
      const applied = await applyProfileMigration(confirmed);
      expect(applied.applied).toBe(true);
      expect(await readFile(sourcePath)).toEqual(Buffer.from(preview.previewBytes!));
      expect(await readFile(applied.backupPath!)).toEqual(original);
      const persisted = JSON.parse(await readFile(join(runtimeHome, "previews", "profile-v1", `claude-${refreshed.operationSha256}.json`), "utf8"));
      const receipt = JSON.parse(persisted.payload.intent.operation.slice("coach:".length));
      expect(receipt.selectedPersona).toBe(preview.manualMarkedPersonaSha256);
      expect(receipt.marked).toBe("gentle-ai:persona");
      expect(receipt.sections).toEqual([]);
      expect(await applyProfileMigration(confirmed)).toMatchObject({ applied: false, changed: false });
      expect(await readdir(join(runtimeHome, "transactions", "profile-v1", "completed"))).toHaveLength(1);
      await rollbackProfileMigration({ transactionId: applied.transactionId!, runtimeHome, homeDir, apply: true });
      expect(await readFile(sourcePath)).toEqual(original);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("manual marked persona rejects absent, malformed, duplicate, and mixed intents", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-manual-marked-invalid-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(root, "runtime");
    const draftDir = join(root, "draft");
    const sourcePath = join(homeDir, ".claude", "CLAUDE.md");
    const span = "<!-- gentle-ai:persona -->\nExternal.\n<!-- /gentle-ai:persona -->";
    try {
      await writeStructuredPersonaMigrationDraft(draftDir, "claude", undefined, "assessment-synthesis");
      await writeInstalledTarget(runtimeHome, "claude", sourcePath, "local-owner");
      await mkdir(join(sourcePath, ".."), { recursive: true });
      const input = { draftDir, target: "claude", runtimeHome, homeDir,
        retireMarkedPersona: "gentle-ai:persona",
        loadInstalledTarget: trustedTargetLoader(runtimeHome, sourcePath, "local-owner") } as const;
      for (const content of ["No marker.\n", "<!-- gentle-ai:persona -->\nUnclosed.\n", `${span}\n${span}\n`,
        "<!-- gentle-ai:persona -->\n<!-- gentle-ai:rules -->\nNested.\n<!-- /gentle-ai:rules -->\n<!-- /gentle-ai:persona -->\n"]) {
        await Bun.write(sourcePath, content);
        await expect(applyProfileMigration({ ...input, apply: false })).rejects.toThrow(/exactly one well-formed|malformed|nested managed region/);
        expect(await readFile(sourcePath, "utf8")).toBe(content);
      }
      await Bun.write(sourcePath, span);
      await expect(applyProfileMigration({ ...input, retireSections: ["Persona"], apply: false }))
        .rejects.toThrow("cannot be combined");
      await expect(applyProfileMigration({ ...input, retireManagedRegions: ["gentle-ai:persona"], apply: false }))
        .rejects.toThrow("cannot be combined");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test("preserves a custom-state Claude persona when synthetic version/receipt cannot attest the executable", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-unattested-persona-"));
    try {
      const fixture = await claudeOrphanFixture(root, "unattested");
      const sourcePath = join(fixture.input.homeDir, ".claude", "CLAUDE.md");
      const original = await readFile(sourcePath);
      await expect(applyProfileMigration({ ...fixture.input, apply: false,
        retireManagedRegions: ["gentle-ai:persona"] }))
        .rejects.toThrow("behavior contract is unverified");
      expect(await readFile(sourcePath)).toEqual(original);
      await expect(readdir(join(fixture.input.runtimeHome, "backups", "profile-migrations")))
        .rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("fails closed when runtime profile or fragment authority is missing, duplicate, mismatched, or unsafe", async () => {
    const cases = [
      ["missing ref", async (f: Awaited<ReturnType<typeof claudeOrphanFixture>>) =>
        Bun.write(join(f.input.runtimeHome, "profiles", "local-owner.yaml"), "name: local-owner\ninclude:\n  - rules/safety\n")],
      ["duplicate ref", async (f: Awaited<ReturnType<typeof claudeOrphanFixture>>) =>
        Bun.write(join(f.input.runtimeHome, "profiles", "local-owner.yaml"), "name: local-owner\ninclude:\n  - persona/jarvis\n  - persona/jarvis\n")],
      ["profile name mismatch", async (f: Awaited<ReturnType<typeof claudeOrphanFixture>>) =>
        Bun.write(join(f.input.runtimeHome, "profiles", "local-owner.yaml"), "name: other\ninclude:\n  - persona/jarvis\n")],
      ["missing fragment", async (f: Awaited<ReturnType<typeof claudeOrphanFixture>>) =>
        rm(join(f.packageRoot, "fragments", "persona", "jarvis.md"))],
      ["body mismatch", async (f: Awaited<ReturnType<typeof claudeOrphanFixture>>) =>
        Bun.write(join(f.packageRoot, "fragments", "persona", "jarvis.md"), "Different persona.\n")],
      ["symlink fragment", async (f: Awaited<ReturnType<typeof claudeOrphanFixture>>) => {
        const path = join(f.packageRoot, "fragments", "persona", "jarvis.md");
        const outside = join(f.packageRoot, "outside.md");
        await Bun.write(outside, "New structured Jarvis persona.\n"); await rm(path); await symlink(outside, path);
      }],
      ["non-regular fragment", async (f: Awaited<ReturnType<typeof claudeOrphanFixture>>) => {
        const path = join(f.packageRoot, "fragments", "persona", "jarvis.md"); await rm(path); await mkdir(path);
      }],
    ] as const;
    for (const [name, mutate] of cases) {
      const root = await mkdtemp(join(tmpdir(), `gentlesmith-runtime-authority-${name.replaceAll(" ", "-")}-`));
      try {
        const fixture = await claudeOrphanFixture(root, "fixture", { fragmentSource: "package" });
        await mutate(fixture);
        await expect(applyProfileMigration({ ...fixture.input, apply: false,
          retireManagedRegions: ["gentle-ai:persona"] })).rejects.toThrow();
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  });

  test("blocks structured persona retirement when installed manager provenance is unverified", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-structured-manager-contract-"));
    try {
      const fixture = await claudeOrphanFixture(root, "fixture");
      const sourcePath = join(fixture.input.homeDir, ".claude", "CLAUDE.md");
      const binaryPath = join(fixture.input.homeDir, "bin", "gentle-ai");
      await mkdir(join(binaryPath, ".."), { recursive: true });
      await Bun.write(binaryPath, "local unverified build\n");
      let observations = 0;
      await expect(applyProfileMigration({ ...fixture.input, apply: false,
        retireManagedRegions: ["gentle-ai:persona"], gentleAiVersionObserver: async () => {
          observations += 1;
          return { status: "present-unverified", version: "2.4.0+dirty", sources: [{
            path: binaryPath, sha256: "untrusted-local-build",
          }] };
        } })).rejects.toThrow("behavior contract");
      expect(observations).toBeGreaterThan(0);
      await expect(applyProfileMigration({ ...fixture.input, apply: false,
        retireManagedRegions: ["gentle-ai:persona"],
        gentleAiVersionObserver: verifiedGentleAiVersion(fixture.input.homeDir, "2.1.6"),
      })).rejects.toThrow("behavior contract");
      await expect(applyProfileMigration({ ...fixture.input, apply: false,
        retireManagedRegions: ["gentle-ai:persona"],
        gentleAiVersionObserver: verifiedGentleAiVersion(fixture.input.homeDir, "3.1.0"),
      })).rejects.toThrow("behavior contract");
      await expect(applyProfileMigration({ ...fixture.input, apply: false,
        retireManagedRegions: ["gentle-ai:persona"],
        gentleAiVersionObserver: async () => ({ status: "absent" }),
      })).rejects.toThrow("behavior contract");
      expect(await readFile(sourcePath, "utf8")).toContain("gentle-ai:persona");
      await expect(readdir(join(fixture.input.runtimeHome, "backups", "profile-migrations"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("blocks orphaned persona retirement when any closed authorization proof is ambiguous", async () => {
    const cases = [
      { name: "missing state", marker: "<!-- gentle-ai:persona -->\nold\n<!-- /gentle-ai:persona -->\n", structuredPersona: true },
      { name: "malformed state", state: "{", marker: "<!-- gentle-ai:persona -->\nold\n<!-- /gentle-ai:persona -->\n", structuredPersona: true },
      { name: "unknown persona state", state: { installed_agents: ["claude-code"], persona: "unknown" }, marker: "<!-- gentle-ai:persona -->\nold\n<!-- /gentle-ai:persona -->\n", structuredPersona: true },
      {
        name: "manager still owns persona",
        state: { installed_agents: ["claude-code"], persona: "neutral" },
        version: "2.1.6",
        marker: "<!-- gentle-ai:persona -->\nold\n<!-- /gentle-ai:persona -->\n",
        structuredPersona: true,
      },
      {
        name: "duplicate marker",
        state: { installed_agents: ["claude-code"], persona: "custom" },
        version: "2.1.6",
        marker: "<!-- gentle-ai:persona -->\none\n<!-- /gentle-ai:persona -->\n<!-- gentle-ai:persona -->\ntwo\n<!-- /gentle-ai:persona -->\n",
        structuredPersona: true,
      },
      { name: "wrong manager marker", state: { installed_agents: ["claude-code"], persona: "custom" }, marker: "<!-- other:persona -->\nold\n<!-- /other:persona -->\n", structuredPersona: true },
      { name: "wrong resource marker", state: { installed_agents: ["claude-code"], persona: "custom" }, marker: "<!-- gentle-ai:rules -->\nold\n<!-- /gentle-ai:rules -->\n", structuredPersona: true },
      { name: "malformed marker", state: { installed_agents: ["claude-code"], persona: "custom" }, marker: "<!-- gentle-ai:persona -->\nold\n", structuredPersona: true },
      {
        name: "no structured active desired persona",
        state: { installed_agents: ["claude-code"], persona: "custom" },
        version: "2.1.6",
        marker: "<!-- gentle-ai:persona -->\nold\n<!-- /gentle-ai:persona -->\n",
        structuredPersona: false,
      },
    ];

    for (const item of cases) {
      const base = await mkdtemp(join(tmpdir(), `gentlesmith-orphan-proof-${item.name.replaceAll(" ", "-")}-`));
      const homeDir = join(base, "home");
      const runtimeHome = join(base, "runtime");
      const draftDir = join(base, "draft");
      const packageRoot = join(base, "package");
      const sourcePath = join(homeDir, ".claude", "CLAUDE.md");
      try {
        if (item.structuredPersona) await writeStructuredPersonaMigrationDraft(draftDir, "claude");
        else await writeSynthesizedMigrationDraft(draftDir, "claude");
        await writeInstalledTarget(runtimeHome, "claude", sourcePath, "local-owner");
        await seedRuntimePersonaAuthority(runtimeHome, packageRoot, "package");
        await mkdir(join(sourcePath, ".."), { recursive: true });
        await Bun.write(sourcePath, item.marker);
        if (item.state !== undefined) {
          await mkdir(join(homeDir, ".gentle-ai"), { recursive: true });
          await Bun.write(join(homeDir, ".gentle-ai", "state.json"),
            typeof item.state === "string" ? item.state : `${JSON.stringify(item.state)}\n`);
        }

        await expect(applyProfileMigration({
          draftDir,
          target: "claude",
          runtimeHome,
          packageRoot,
          homeDir,
          apply: false,
          retireManagedRegions: ["gentle-ai:persona"],
          loadInstalledTarget: trustedTargetLoader(runtimeHome, sourcePath, "local-owner"),
          gentleAiVersionObserver: verifiedGentleAiVersion(homeDir,
            "version" in item ? item.version : "2.1.6"),
        })).rejects.toThrow("ambiguous");
        expect(await readFile(sourcePath, "utf8")).toBe(item.marker);
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    }
  });

  test("authorizes desired persona only from one embedded non-empty context artifact with the exact persona tag", async () => {
    const cases: Array<{ name: string; artifacts: PersonaProofArtifact[]; draftSource?: string }> = [
      {
        name: "persona-shaped path without tag",
        artifacts: [{ id: "jarvis", ref: "persona/jarvis", type: "context", exposure: "embed", body: "Desired persona." }],
      },
      {
        name: "generic jarvis context without tag",
        artifacts: [{ id: "jarvis-core", type: "context", exposure: "embed", body: "Persona behavior without authority." }],
      },
      {
        name: "persona tag exposed as mention",
        artifacts: [{ id: "jarvis", type: "context", exposure: "mention", tags: ["persona"], body: "Desired persona." }],
      },
      {
        name: "persona tag exposed as none",
        artifacts: [{ id: "jarvis", type: "context", exposure: "none", tags: ["persona"], body: "Desired persona." }],
      },
      {
        name: "empty tagged persona body",
        artifacts: [{ id: "jarvis", type: "context", exposure: "embed", tags: ["persona"], body: "" }],
      },
      {
        name: "two tagged personas",
        artifacts: [
          { id: "jarvis", type: "context", exposure: "embed", tags: ["persona"], body: "First persona." },
          { id: "learning-coach", type: "context", exposure: "embed", tags: ["persona"], body: "Second persona." },
        ],
      },
      ...(["rule", "mention", "none", "empty"] as const).map((kind) => ({
        name: `valid persona plus tagged ${kind}`,
        artifacts: [
          { id: "jarvis", type: "context" as const, exposure: "embed" as const, tags: ["persona"], body: "Valid persona." },
          { id: `second-${kind}`, type: kind === "rule" ? "rule" as const : "context" as const,
            exposure: kind === "mention" ? "mention" as const : kind === "none" ? "none" as const : "embed" as const,
            tags: ["persona"], body: kind === "empty" ? "" : "Second declaration." },
        ],
      })),
      {
        name: "assessment synthesis tag is informational",
        draftSource: "assessment-synthesis",
        artifacts: [{ id: "jarvis", type: "context", exposure: "embed", tags: ["persona"], body: "Model-declared persona." }],
      },
    ];

    for (const item of cases) {
      const root = await mkdtemp(join(tmpdir(), `gentlesmith-desired-persona-proof-${item.name.replaceAll(" ", "-")}-`));
      try {
        const fixture = await claudeOrphanFixture(root, "fixture");
        await rm(fixture.input.draftDir, { recursive: true, force: true });
        await writeStructuredPersonaMigrationDraft(fixture.input.draftDir, "claude", item.artifacts, item.draftSource);
        await expect(applyProfileMigration({ ...fixture.input, apply: false,
          retireManagedRegions: ["gentle-ai:persona"] })).rejects.toThrow("ambiguous");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  test("rejects arbitrary external managed-region retirement and legacy precomputed persona removal", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-closed-reconciliation-"));
    try {
      const synthesized = await claudeOrphanFixture(root, "arbitrary");
      await expect(applyProfileMigration({
        ...synthesized.input,
        apply: false,
        retireManagedRegions: ["gentle-ai:sdd-orchestrator"],
      })).rejects.toThrow("only gentle-ai:persona");

      const legacy = await precomputedClaudePersonaFixture(root);
      await expect(applyProfileMigration({
        draftDir: legacy.draftDir,
        target: "claude",
        runtimeHome: legacy.runtimeHome,
        homeDir: legacy.homeDir,
        apply: false,
      })).rejects.toThrow("Legacy precomputed migration is retired");
      expect(await readFile(legacy.sourcePath, "utf8")).toContain("gentle-ai:persona");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("plans a synthesized draft against the installed target, applies only its managed region, and rolls back", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-synthesized-migration-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(root, "runtime");
    const draftDir = join(root, "draft");
    const sourcePath = join(homeDir, ".codex", "AGENTS.md");
    const original = [
      "Outside before.",
      "",
      "<!-- gentle-ai-overlay:gentlesmith -->",
      "Old managed behavior.",
      "<!-- /gentle-ai-overlay:gentlesmith -->",
      "",
      "Outside after.",
      "",
    ].join("\n");

    try {
      await writeSynthesizedMigrationDraft(draftDir, "codex");
      await writeInstalledTarget(runtimeHome, "codex", sourcePath);
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await Bun.write(sourcePath, original);


      const preview = runCoach(homeDir, runtimeHome,
        "migrate", "--from", draftDir, "--target", "codex");
      expect([preview.exitCode, preview.stderr.toString()]).toEqual([0, ""]);
      expect(preview.stdout.toString()).toContain("Migration preview for codex");
      expect(preview.stdout.toString()).toContain("New Jarvis behavior.");
      const artifactPath = join(draftDir, "migration-previews", "codex.md");
      expect(preview.stdout.toString().replaceAll("/private/var/", "/var/")).toContain(`Preview: ${artifactPath}`);
      expect(await readFile(artifactPath, "utf8")).toContain("New Jarvis behavior.");
      const operationSha = preview.stdout.toString().match(/Operation SHA-256: ([a-f0-9]{64})/)?.[1]!;
      const previewSha = extractPreviewSha(preview.stdout.toString());
      expect(await readFile(sourcePath, "utf8")).toBe(original);
      expect((await readdir(runtimeHome)).sort()).toEqual([".target-authority", "previews", "targets"]);

      const applied = runCoach(homeDir, runtimeHome,
        "migrate", "--from", draftDir, "--target", "codex", "--apply",
        "--expect-preview-sha", previewSha, "--expect-operation-sha", operationSha);
      expect(applied.exitCode).toBe(0);
      const migrated = await readFile(sourcePath, "utf8");
      expect(migrated).toStartWith("Outside before.\n\n<!-- gentle-ai-overlay:gentlesmith -->");
      expect(migrated).toContain("New Jarvis behavior.");
      expect(migrated).toEndWith("<!-- /gentle-ai-overlay:gentlesmith -->\n\nOutside after.\n");
      expect(migrated).not.toContain("Old managed behavior.");
      const transactionId = applied.stdout.toString().match(/Transaction: (\S+)/)?.[1];
      expect(transactionId).toBeTruthy();
      const transactionDir = join(runtimeHome, "transactions", "profile-v1", "completed", `codex-${operationSha}`);
      expect(await readFile(join(transactionDir, "destination.before"), "utf8")).toBe(original);
      expect(JSON.parse(await readFile(join(transactionDir, "journal.json"), "utf8")).previewHash).toBe(operationSha);

      const second = runCoach(homeDir, runtimeHome,
        "migrate", "--from", draftDir, "--target", "codex", "--apply",
        "--expect-preview-sha", previewSha, "--expect-operation-sha", operationSha);
      expect(second.exitCode).toBe(0);
      expect(second.stdout.toString()).toContain("No migration changes for codex");
      expect(await readdir(join(runtimeHome, "transactions", "profile-v1", "completed"))).toHaveLength(1);

      const rollback = runCoach(homeDir, runtimeHome,
        "rollback", "--transaction", transactionId!, "--apply");
      expect([rollback.exitCode, rollback.stderr.toString()]).toEqual([0, ""]);
      expect(await readFile(sourcePath, "utf8")).toBe(original);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("retires selected normalized H2 sections while preserving foreign managed blocks and binds apply to preview", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-section-retirement-"));
    const homeDir = join(root, "home");
    const runtimeHome = join(root, "runtime");
    const draftDir = join(root, "draft");
    const sourcePath = join(homeDir, ".codex", "AGENTS.md");
    const original = [
      "Foreign preamble.",
      "",
      "## Persona (Legacy Baseline)",
      "",
      "Old persona behavior.",
      "",
      "## Memory",
      "",
      "<!-- gentle-ai:engram-protocol -->",
      "Preserve Engram exactly.",
      "<!-- /gentle-ai:engram-protocol -->",
      "",
      "## Rules",
      "",
      "Old conflicting rules.",
      "",
      "## Triggers",
      "",
      "<!-- gentle-ai:skill-triggers -->",
      "Preserve triggers exactly.",
      "<!-- /gentle-ai:skill-triggers -->",
      "",
    ].join("\n");
    const preserved = [
      "Foreign preamble.",
      "",
      "## Memory",
      "",
      "<!-- gentle-ai:engram-protocol -->",
      "Preserve Engram exactly.",
      "<!-- /gentle-ai:engram-protocol -->",
      "",
      "## Triggers",
      "",
      "<!-- gentle-ai:skill-triggers -->",
      "Preserve triggers exactly.",
      "<!-- /gentle-ai:skill-triggers -->",
      "",
    ].join("\n");

    try {
      await writeSynthesizedMigrationDraft(draftDir, "codex");
      await writeInstalledTarget(runtimeHome, "codex", sourcePath);
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await Bun.write(sourcePath, original);

      const preview = runCoach(homeDir, runtimeHome,
        "migrate", "--from", draftDir, "--target", "codex",
        "--retire-section", "  PERSONA  ",
        "--retire-section", "Rules (obsolete)");
      expect([preview.exitCode, preview.stderr.toString()]).toEqual([0, ""]);
      const output = preview.stdout.toString();
      const operationSha = preview.stdout.toString().match(/Operation SHA-256: ([a-f0-9]{64})/)?.[1]!;
      const previewSha = extractPreviewSha(output);
      const sourceSha = output.match(/Source SHA-256: ([a-f0-9]{64})/)?.[1]!;
      const retirementSha = output.match(/Selected retirement SHA-256: ([a-f0-9]{64})/)?.[1]!;
      expect(output.replaceAll("/private/var/", "/var/")).toContain(`Preview: ${join(draftDir, "migration-previews", "codex.md")}`);
      expect(output).toContain("Retired sections: Persona (Legacy Baseline), Rules");
      expect(output).toContain(`--expect-preview-sha ${previewSha}`);
      expect(output).toContain(`--expect-source-sha ${sourceSha}`);
      expect(output).toContain(`--confirm-retirement-sha ${retirementSha}`);
      expect(output).toContain("--retire-section '  PERSONA  '");
      expect(output).toContain("--retire-section 'Rules (obsolete)'");
      expect(output).toContain('Exact deleted bytes (UTF-8 JSON): "## Persona (Legacy Baseline)\\n\\nOld persona behavior.');
      expect(output).toContain('Exact deleted bytes (UTF-8 JSON): "## Rules\\n\\nOld conflicting rules.');
      expect(output.split("Final migration preview:")[1]).not.toContain("Old persona behavior.");
      expect(output.split("Final migration preview:")[1]).not.toContain("Old conflicting rules.");
      expect(output).toContain("Preserve Engram exactly.");
      expect(output).toContain("Preserve triggers exactly.");
      expect(await readFile(sourcePath, "utf8")).toBe(original);

      const applied = runCoach(homeDir, runtimeHome,
        "migrate", "--from", draftDir, "--target", "codex", "--apply",
        "--expect-preview-sha", previewSha, "--expect-operation-sha", operationSha, "--expect-source-sha", sourceSha,
        "--confirm-retirement-sha", retirementSha,
        "--retire-section", "  PERSONA  ",
        "--retire-section", "Rules (obsolete)");
      expect([applied.exitCode, applied.stderr.toString()]).toEqual([0, ""]);
      const migrated = await readFile(sourcePath, "utf8");
      expect(migrated).toEndWith(preserved);
      expect(migrated).not.toContain("Old persona behavior.");
      expect(migrated).not.toContain("Old conflicting rules.");
      const transactionId = applied.stdout.toString().match(/Transaction: (\S+)/)?.[1];
      expect(transactionId).toBeTruthy();
      const transactionRoot = join(runtimeHome, "transactions", "profile-v1", "completed");
      expect(await readFile(join(transactionRoot, `codex-${operationSha}`, "destination.before"), "utf8")).toBe(original);

      const repeated = runCoach(homeDir, runtimeHome,
        "migrate", "--from", draftDir, "--target", "codex", "--apply",
        "--expect-preview-sha", previewSha, "--expect-operation-sha", operationSha, "--expect-source-sha", sourceSha,
        "--confirm-retirement-sha", retirementSha,
        "--retire-section", "  PERSONA  ",
        "--retire-section", "Rules (obsolete)");
      expect([repeated.exitCode, repeated.stderr.toString()]).toEqual([0, ""]);
      expect(repeated.stdout.toString()).toContain("No migration changes for codex");
      expect(await readdir(transactionRoot)).toHaveLength(1);

      const rollback = runCoach(homeDir, runtimeHome,
        "rollback", "--transaction", transactionId!, "--apply");
      expect([rollback.exitCode, rollback.stderr.toString()]).toEqual([0, ""]);
      expect(await readFile(sourcePath, "utf8")).toBe(original);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("requires exact source and selected-byte confirmation for manual H2 retirement", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-manual-retirement-proof-"));
    const originalPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const original = "## Persona\n\nOld private wording.\n\n## Memory\n\nKeep this section.\n";
      const setup = await synthesizedSourceFixture(root, "proof", original);
      const input = {
        draftDir: setup.draftDir,
        target: "codex",
        runtimeHome: setup.runtimeHome,
        homeDir: setup.homeDir,
        retireSections: ["Persona"],
        loadInstalledTarget: trustedTargetLoader(setup.runtimeHome, setup.sourcePath),
      } as const;
      const preview = await applyProfileMigration({ ...input, apply: false });
      expect(preview.sourceSha256).toBe(sha256(original));
      expect(preview.retirementSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(preview.retiredSectionPreviews).toEqual([{
        heading: "Persona",
        bytes: Buffer.from("## Persona\n\nOld private wording.\n\n"),
        sha256: sha256("## Persona\n\nOld private wording.\n\n"),
      }]);

      await expect(applyProfileMigration({ ...input, apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        expectedRetirementSha: preview.retirementSha256,
      })).rejects.toThrow("--expect-source-sha is required");
      await expect(applyProfileMigration({ ...input, apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        expectedSourceSha: preview.sourceSha256,
      })).rejects.toThrow("--confirm-retirement-sha is required");
      await expect(applyProfileMigration({ ...input, apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        expectedSourceSha: preview.sourceSha256,
        expectedRetirementSha: "0".repeat(64),
      })).rejects.toThrow("selected retirement SHA-256 does not match");
      expect(await readFile(setup.sourcePath, "utf8")).toBe(original);
      await expect(readdir(join(setup.runtimeHome, "backups", "profile-migrations"))).rejects.toThrow();

      const applied = await applyProfileMigration({ ...input, apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        expectedSourceSha: preview.sourceSha256,
        expectedRetirementSha: preview.retirementSha256,
      });
      expect(applied.applied).toBe(true);
      expect(await readFile(applied.backupPath!, "utf8")).toBe(original);
      const rollback = await rollbackProfileMigration({
        transactionId: applied.transactionId!, runtimeHome: setup.runtimeHome,
        homeDir: setup.homeDir, apply: true,
      });
      expect(rollback.rolledBack).toBe(true);
      expect(await readFile(setup.sourcePath, "utf8")).toBe(original);
    } finally {
      process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects drift entirely inside a deleted H2 even when final preview bytes are unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-manual-retirement-drift-"));
    const originalPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const original = "## Persona\n\nOriginal text.\n\n## Memory\n\nPreserve.\n";
      const setup = await synthesizedSourceFixture(root, "drift", original);
      const input = {
        draftDir: setup.draftDir, target: "codex", runtimeHome: setup.runtimeHome,
        homeDir: setup.homeDir, retireSections: ["Persona"],
        loadInstalledTarget: trustedTargetLoader(setup.runtimeHome, setup.sourcePath),
      } as const;
      const preview = await applyProfileMigration({ ...input, apply: false });
      const drifted = original.replace("Original text.", "Changed text.");
      await Bun.write(setup.sourcePath, drifted);
      const refreshed = await applyProfileMigration({ ...input, apply: false });
      expect(refreshed.previewSha256).toBe(preview.previewSha256);
      expect(refreshed.sourceSha256).not.toBe(preview.sourceSha256);
      await expect(applyProfileMigration({ ...input, apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        expectedSourceSha: preview.sourceSha256,
        expectedRetirementSha: preview.retirementSha256,
      })).rejects.toThrow("reviewed source SHA-256 does not match");
      expect(await readFile(setup.sourcePath, "utf8")).toBe(drifted);
      await expect(readdir(join(setup.runtimeHome, "backups", "profile-migrations"))).rejects.toThrow();
    } finally {
      process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("binds manual H2 retirement to the canonical target behind a safe parent alias", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-manual-retirement-alias-"));
    const originalPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const homeDir = join(root, "home");
      const runtimeHome = join(root, "runtime");
      const draftDir = join(root, "draft");
      const lexicalSource = join(homeDir, ".codex", "AGENTS.md");
      const original = "## Persona\n\nDelete only this.\n";
      await writeSynthesizedMigrationDraft(draftDir, "codex");
      await writeInstalledTarget(runtimeHome, "codex", lexicalSource);
      for (const name of ["codex-a", "codex-b"]) {
        await mkdir(join(homeDir, name), { recursive: true });
        await Bun.write(join(homeDir, name, "AGENTS.md"), original);
      }
      await symlink("codex-a", join(homeDir, ".codex"), "dir");
      const input = {
        draftDir, target: "codex", runtimeHome, homeDir,
        retireSections: ["Persona"],
        loadInstalledTarget: trustedTargetLoader(runtimeHome, lexicalSource),
      } as const;
      const preview = await applyProfileMigration({ ...input, apply: false });
      expect(preview.sourcePath).toBe(await realpath(join(homeDir, "codex-a", "AGENTS.md")));
      await rm(join(homeDir, ".codex"));
      await symlink("codex-b", join(homeDir, ".codex"), "dir");
      await expect(applyProfileMigration({ ...input, apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        expectedSourceSha: preview.sourceSha256,
        expectedRetirementSha: preview.retirementSha256,
      })).rejects.toThrow("selected retirement SHA-256 does not match");
      expect(await readFile(join(homeDir, "codex-a", "AGENTS.md"), "utf8")).toBe(original);
      expect(await readFile(join(homeDir, "codex-b", "AGENTS.md"), "utf8")).toBe(original);
      await expect(readdir(join(runtimeHome, "backups", "profile-migrations"))).rejects.toThrow();
    } finally {
      process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("renders non-UTF-8 selected deletion bytes as exact base64 instead of lossy text", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retirement-preview-bytes-"));
    try {
      const setup = await synthesizedSourceFixture(root, "selected-bytes", "## Persona\n\nOld.\n");
      const selected = Buffer.concat([
        Buffer.from("## Persona\n\n", "utf8"), Buffer.from([0x80]), Buffer.from("\n", "utf8"),
      ]);
      await Bun.write(setup.sourcePath, Buffer.concat([
        selected, Buffer.from("## Memory\n\nKeep.\n", "utf8"),
      ]));
      const preview = runCoach(setup.homeDir, setup.runtimeHome,
        "migrate", "--from", setup.draftDir, "--target", "codex",
        "--retire-section", "Persona");
      expect([preview.exitCode, preview.stderr.toString()]).toEqual([0, ""]);
      expect(preview.stdout.toString()).toContain(
        `Exact deleted bytes (base64): ${selected.toString("base64")}`,
      );
      expect(preview.stdout.toString()).not.toContain("�");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects retiring sections that contain or overlap managed markers", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-section-marker-overlap-"));
    try {
      for (const fixture of [
        {
          name: "gentle-ai",
          heading: "Memory",
          source: "## Memory\n\n<!-- gentle-ai:engram-protocol -->\nKeep.\n<!-- /gentle-ai:engram-protocol -->\n",
        },
        {
          name: "gentlesmith",
          heading: "Persona",
          source: "## Persona\n\n<!-- gentle-ai-overlay:gentlesmith -->\nOld.\n<!-- /gentle-ai-overlay:gentlesmith -->\n",
        },
      ]) {
        const setup = await synthesizedSourceFixture(root, fixture.name, fixture.source);
        const preview = runCoach(setup.homeDir, setup.runtimeHome,
          "migrate", "--from", setup.draftDir, "--target", "codex",
          "--retire-section", fixture.heading);
        expect(preview.exitCode).not.toBe(0);
        expect(preview.stderr.toString()).toContain("overlaps a managed region");
        expect(await readFile(setup.sourcePath, "utf8")).toBe(fixture.source);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails closed for missing, duplicate, and fenced retirement headings", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-section-retirement-matches-"));
    try {
      const cases = [
        { name: "missing", source: "## Rules\n\nKeep.\n", error: "no matching H2 section" },
        {
          name: "duplicate",
          source: "## Persona\n\nFirst.\n\n## Persona (legacy)\n\nSecond.\n",
          error: "multiple matching H2 sections",
        },
        {
          name: "fenced",
          source: "```markdown\n## Persona\n\nExample only.\n```\n",
          error: "no matching H2 section",
        },
      ];
      for (const fixture of cases) {
        const setup = await synthesizedSourceFixture(root, fixture.name, fixture.source);
        const preview = runCoach(setup.homeDir, setup.runtimeHome,
          "migrate", "--from", setup.draftDir, "--target", "codex",
          "--retire-section", "Persona");
        expect(preview.exitCode).not.toBe(0);
        expect(preview.stderr.toString()).toContain(fixture.error);
        expect(await readFile(setup.sourcePath, "utf8")).toBe(fixture.source);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("requires the synthesized preview hash and rejects mismatch or post-preview drift", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-preview-hash-"));
    try {
      const setup = await synthesizedSourceFixture(root, "hash", "## Persona\n\nOld persona.\n");
      const flags = ["--retire-section", "Persona"];
      const missing = runCoach(setup.homeDir, setup.runtimeHome,
        "migrate", "--from", setup.draftDir, "--target", "codex", "--apply", ...flags);
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stderr.toString()).toContain("--expect-preview-sha is required");

      const preview = runCoach(setup.homeDir, setup.runtimeHome,
        "migrate", "--from", setup.draftDir, "--target", "codex", ...flags);
      const operationSha = preview.stdout.toString().match(/Operation SHA-256: ([a-f0-9]{64})/)?.[1]!;
      const previewSha = extractPreviewSha(preview.stdout.toString());
      const sourceSha = preview.stdout.toString().match(/Source SHA-256: ([a-f0-9]{64})/)?.[1]!;
      const retirementSha = preview.stdout.toString().match(/Selected retirement SHA-256: ([a-f0-9]{64})/)?.[1]!;
      const mismatch = runCoach(setup.homeDir, setup.runtimeHome,
        "migrate", "--from", setup.draftDir, "--target", "codex", "--apply",
        "--expect-preview-sha", "0".repeat(64), "--expect-operation-sha", operationSha, "--expect-source-sha", sourceSha,
        "--confirm-retirement-sha", retirementSha, ...flags);
      expect(mismatch.exitCode).not.toBe(0);
      expect(mismatch.stderr.toString()).toContain("reviewed preview SHA-256 does not match");

      await Bun.write(setup.sourcePath, "Drifted preamble.\n\n## Persona\n\nOld persona.\n");
      const drift = runCoach(setup.homeDir, setup.runtimeHome,
        "migrate", "--from", setup.draftDir, "--target", "codex", "--apply",
        "--expect-preview-sha", previewSha, "--expect-operation-sha", operationSha, "--expect-source-sha", sourceSha,
        "--confirm-retirement-sha", retirementSha, ...flags);
      expect(drift.exitCode).not.toBe(0);
      expect(drift.stderr.toString()).toContain("reviewed source SHA-256 does not match");
      await expect(readdir(join(setup.runtimeHome, "backups", "profile-migrations"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not treat an unproven missing retirement request as an idempotent apply", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retirement-idempotence-proof-"));
    const originalPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const setup = await synthesizedSourceFixture(root, "missing-intent", "Current instructions.\n");
      const loadInstalledTarget = trustedTargetLoader(setup.runtimeHome, setup.sourcePath);
      const preview = await applyProfileMigration({
        draftDir: setup.draftDir,
        target: "codex",
        runtimeHome: setup.runtimeHome,
        homeDir: setup.homeDir,
        apply: false,
        loadInstalledTarget,
      });
      await applyProfileMigration({
        draftDir: setup.draftDir,
        target: "codex",
        runtimeHome: setup.runtimeHome,
        homeDir: setup.homeDir,
        apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        loadInstalledTarget,
      });

      await expect(applyProfileMigration({
        draftDir: setup.draftDir,
        target: "codex",
        runtimeHome: setup.runtimeHome,
        homeDir: setup.homeDir,
        apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        expectedSourceSha: preview.sourceSha256,
        expectedRetirementSha: "0".repeat(64),
        retireSections: ["DefinitelyMissing"],
        loadInstalledTarget,
      })).rejects.toThrow("receipt selection");
      expect(await readdir(join(setup.runtimeHome, "transactions", "profile-v1", "completed"))).toHaveLength(1);
    } finally {
      process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves non-UTF-8 bytes outside a retired section in preview and apply", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retirement-byte-preservation-"));
    const originalPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const setup = await migrationGuardFixture(root, "invalid-byte");
      await writeInstalledTarget(setup.runtimeHome, "codex", setup.sourcePath);
      const preserved = Buffer.concat([
        Buffer.from("Preserved prefix: ", "utf8"),
        Buffer.from([0x80]),
        Buffer.from("\n", "utf8"),
      ]);
      const original = Buffer.concat([
        preserved,
        Buffer.from("\n## Persona\n\nOld persona.\n", "utf8"),
      ]);
      await Bun.write(setup.sourcePath, original);
      const loadInstalledTarget = trustedTargetLoader(setup.runtimeHome, setup.sourcePath);

      const preview = await applyProfileMigration({
        draftDir: setup.draftDir,
        target: "codex",
        runtimeHome: setup.runtimeHome,
        homeDir: setup.homeDir,
        apply: false,
        retireSections: ["Persona"],
        loadInstalledTarget,
      });
      expect(preview.previewBytes).toBeDefined();
      const previewBytes = Buffer.from(preview.previewBytes!);
      const preservedOffset = previewBytes.indexOf(Buffer.from("Preserved prefix: ", "utf8"));
      expect(preservedOffset).toBeGreaterThanOrEqual(0);
      expect(previewBytes.subarray(preservedOffset, preservedOffset + preserved.length)).toEqual(preserved);
      expect(preview.previewSha256).toBe(sha256(previewBytes));

      await applyProfileMigration({
        draftDir: setup.draftDir,
        target: "codex",
        runtimeHome: setup.runtimeHome,
        homeDir: setup.homeDir,
        apply: true,
        expectedPreviewSha: preview.previewSha256, expectedOperationSha: preview.operationSha256,
        expectedSourceSha: preview.sourceSha256,
        expectedRetirementSha: preview.retirementSha256,
        retireSections: ["Persona"],
        loadInstalledTarget,
      });
      expect(await readFile(setup.sourcePath)).toEqual(previewBytes);
    } finally {
      process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("synthesized migration fails closed for target trust, destination identity, profile support, and ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-synthesized-migration-guards-"));
    try {
      const missing = await migrationGuardFixture(root, "missing");
      const unknown = runCoach(missing.homeDir, missing.runtimeHome,
        "migrate", "--from", missing.draftDir, "--target", "codex");
      expect(unknown.exitCode).not.toBe(0);
      expect(unknown.stderr.toString()).toContain("trusted installed target");

      const mismatch = await migrationGuardFixture(root, "mismatch");
      await writeInstalledTarget(mismatch.runtimeHome, "codex", join(mismatch.homeDir, ".claude", "CLAUDE.md"));
      await mkdir(join(mismatch.homeDir, ".claude"), { recursive: true });
      await Bun.write(join(mismatch.homeDir, ".claude", "CLAUDE.md"), "Claude destination.\n");
      const wrongDestination = runCoach(mismatch.homeDir, mismatch.runtimeHome,
        "migrate", "--from", mismatch.draftDir, "--target", "codex");
      expect(wrongDestination.exitCode).not.toBe(0);
      expect(wrongDestination.stderr.toString()).toContain("not a recognized codex instruction file");

      const unsupported = await migrationGuardFixture(root, "unsupported", "claude");
      await writeInstalledTarget(unsupported.runtimeHome, "codex", unsupported.sourcePath);
      const missingSupport = runCoach(unsupported.homeDir, unsupported.runtimeHome,
        "migrate", "--from", unsupported.draftDir, "--target", "codex");
      expect(missingSupport.exitCode).not.toBe(0);
      expect(missingSupport.stderr.toString()).toContain("does not declare target codex");

      const owned = await migrationGuardFixture(root, "owned");
      await writeInstalledTarget(owned.runtimeHome, "codex", owned.sourcePath);
      await mkdir(join(owned.homeDir, ".gentle-ai"), { recursive: true });
      await Bun.write(join(owned.homeDir, ".gentle-ai", "state.json"), JSON.stringify({
        installed_agents: ["codex"],
        persona: "neutral",
      }));
      const ambiguous = runCoach(owned.homeDir, owned.runtimeHome,
        "migrate", "--from", owned.draftDir, "--target", "codex");
      expect(ambiguous.exitCode).not.toBe(0);
      expect(ambiguous.stderr.toString()).toContain("whole-file-intersection");
      expect(await readFile(owned.sourcePath, "utf8")).toBe("Current instructions.\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails closed when managed-update compatibility cannot attest the observed manager", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-managed-update-migration-"));
    try {
      const fixture = await migrationGuardFixture(root, "compatibility");
      await writeInstalledTarget(fixture.runtimeHome, "codex", fixture.sourcePath);
      await mkdir(join(fixture.homeDir, ".gentle-ai"), { recursive: true });
      await Bun.write(join(fixture.homeDir, ".gentle-ai", "state.json"), JSON.stringify({
        installed_agents: ["codex"], persona: "custom",
      }));
      const input = {
        draftDir: fixture.draftDir,
        target: "codex",
        runtimeHome: fixture.runtimeHome,
        homeDir: fixture.homeDir,
        apply: false,
        loadInstalledTarget: trustedTargetLoader(fixture.runtimeHome, fixture.sourcePath),
        gentleAiVersionObserver: verifiedGentleAiVersion(fixture.homeDir),
      } as const;

      await expect(applyProfileMigration({
        ...input,
        gentleAiCompatibilityDecision: async () => ({
          status: "incompatible",
          provenance: { status: "verified", version: "2.1.6", releaseCommit: "a".repeat(40) },
          gaps: ["rollback-semantics"],
          pilot: "no-go",
        }),
      })).rejects.toThrow("whole-file-intersection");
      expect(await readFile(fixture.sourcePath, "utf8")).toBe("Current instructions.\n");

      const preview = await applyProfileMigration({
        ...input,
        gentleAiCompatibilityDecision: async () => ({
          status: "compatible",
          provenance: { status: "verified", version: "2.1.6", releaseCommit: "a".repeat(40) },
          gaps: [],
          pilot: "go",
        }),
      });
      expect(preview).toMatchObject({ applied: false, changed: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a synthesized target loaded through a symlinked runtime targets root", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-synthesized-target-root-link-"));
    try {
      const fixture = await migrationGuardFixture(root, "linked-target-root");
      const outsideTargets = join(root, "outside-targets");
      await mkdir(outsideTargets, { recursive: true });
      await Bun.write(join(outsideTargets, "codex.yaml"), [
        "agent: codex",
        "profile: legacy-placeholder",
        `destination: ${JSON.stringify(fixture.sourcePath)}`,
        "mode: prepend",
        "enabled: true",
        "",
      ].join("\n"));
      await mkdir(fixture.runtimeHome, { recursive: true });
      await symlink(outsideTargets, join(fixture.runtimeHome, "targets"), "dir");

      const preview = runCoach(fixture.homeDir, fixture.runtimeHome,
        "migrate", "--from", fixture.draftDir, "--target", "codex");

      expect(preview.exitCode).not.toBe(0);
      expect(preview.stderr.toString()).toContain("trusted runtime");
      expect(await readFile(fixture.sourcePath, "utf8")).toBe("Current instructions.\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects retired precomputed migration: previews, applies, and rolls back one target with durable verification", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retired-precomputed-"));
    try {
      const homeDir = join(root, "home"), runtimeHome = join(root, "runtime"), draftDir = join(root, "draft");
      const sourcePath = join(homeDir, ".codex", "AGENTS.md");
      const original = Buffer.from("Unowned original bytes.\n");
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await writeFile(sourcePath, original);
      await writeMigrationDraft(draftDir, sourcePath, original.toString(), "<!-- gentlesmith-migration-preview target=codex -->\nUnsafe replacement\n");
      const invoke = (apply: boolean) => applyProfileMigration({ draftDir, target: "codex", runtimeHome, homeDir, apply });
      for (const apply of [false, true]) await expect(invoke(apply)).rejects.toThrow("Legacy precomputed migration is retired");
      const cli = runCoach(homeDir, runtimeHome, "migrate", "--from", draftDir, "--target", "codex", "--apply");
      expect(cli.exitCode).not.toBe(0);
      expect(cli.stderr.toString()).toContain("assessment-synthesis");
      expect(await readFile(sourcePath)).toEqual(original);
      await expect(readdir(join(runtimeHome, "backups"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("rejects retired precomputed migration: refuses stale sources and refuses rollback over later user changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retired-precomputed-"));
    try {
      const homeDir = join(root, "home"), runtimeHome = join(root, "runtime"), draftDir = join(root, "draft");
      const sourcePath = join(homeDir, ".codex", "AGENTS.md");
      const original = Buffer.from("Unowned original bytes.\n");
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await writeFile(sourcePath, original);
      await writeMigrationDraft(draftDir, sourcePath, original.toString(), "<!-- gentlesmith-migration-preview target=codex -->\nUnsafe replacement\n");
      const invoke = (apply: boolean) => applyProfileMigration({ draftDir, target: "codex", runtimeHome, homeDir, apply });
      for (const apply of [false, true]) await expect(invoke(apply)).rejects.toThrow("Legacy precomputed migration is retired");
      const cli = runCoach(homeDir, runtimeHome, "migrate", "--from", draftDir, "--target", "codex", "--apply");
      expect(cli.exitCode).not.toBe(0);
      expect(cli.stderr.toString()).toContain("assessment-synthesis");
      expect(await readFile(sourcePath)).toEqual(original);
      await expect(readdir(join(runtimeHome, "backups"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("rejects retired precomputed migration: exposes preview-first migrate and rollback commands through coach", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retired-precomputed-"));
    try {
      const homeDir = join(root, "home"), runtimeHome = join(root, "runtime"), draftDir = join(root, "draft");
      const sourcePath = join(homeDir, ".codex", "AGENTS.md");
      const original = Buffer.from("Unowned original bytes.\n");
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await writeFile(sourcePath, original);
      await writeMigrationDraft(draftDir, sourcePath, original.toString(), "<!-- gentlesmith-migration-preview target=codex -->\nUnsafe replacement\n");
      const invoke = (apply: boolean) => applyProfileMigration({ draftDir, target: "codex", runtimeHome, homeDir, apply });
      for (const apply of [false, true]) await expect(invoke(apply)).rejects.toThrow("Legacy precomputed migration is retired");
      const cli = runCoach(homeDir, runtimeHome, "migrate", "--from", draftDir, "--target", "codex", "--apply");
      expect(cli.exitCode).not.toBe(0);
      expect(cli.stderr.toString()).toContain("assessment-synthesis");
      expect(await readFile(sourcePath)).toEqual(original);
      await expect(readdir(join(runtimeHome, "backups"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("rejects retired precomputed migration: refuses live paths outside home and previews that escape the draft", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retired-precomputed-"));
    try {
      const homeDir = join(root, "home"), runtimeHome = join(root, "runtime"), draftDir = join(root, "draft");
      const sourcePath = join(homeDir, ".codex", "AGENTS.md");
      const original = Buffer.from("Unowned original bytes.\n");
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await writeFile(sourcePath, original);
      await writeMigrationDraft(draftDir, sourcePath, original.toString(), "<!-- gentlesmith-migration-preview target=codex -->\nUnsafe replacement\n");
      const invoke = (apply: boolean) => applyProfileMigration({ draftDir, target: "codex", runtimeHome, homeDir, apply });
      for (const apply of [false, true]) await expect(invoke(apply)).rejects.toThrow("Legacy precomputed migration is retired");
      const cli = runCoach(homeDir, runtimeHome, "migrate", "--from", draftDir, "--target", "codex", "--apply");
      expect(cli.exitCode).not.toBe(0);
      expect(cli.stderr.toString()).toContain("assessment-synthesis");
      expect(await readFile(sourcePath)).toEqual(original);
      await expect(readdir(join(runtimeHome, "backups"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("rejects retired precomputed migration: restores byte-exact backups and recovers an applying transaction", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retired-precomputed-"));
    try {
      const homeDir = join(root, "home"), runtimeHome = join(root, "runtime"), draftDir = join(root, "draft");
      const sourcePath = join(homeDir, ".codex", "AGENTS.md");
      const original = Buffer.from("Unowned original bytes.\n");
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await writeFile(sourcePath, original);
      await writeMigrationDraft(draftDir, sourcePath, original.toString(), "<!-- gentlesmith-migration-preview target=codex -->\nUnsafe replacement\n");
      const invoke = (apply: boolean) => applyProfileMigration({ draftDir, target: "codex", runtimeHome, homeDir, apply });
      for (const apply of [false, true]) await expect(invoke(apply)).rejects.toThrow("Legacy precomputed migration is retired");
      const cli = runCoach(homeDir, runtimeHome, "migrate", "--from", draftDir, "--target", "codex", "--apply");
      expect(cli.exitCode).not.toBe(0);
      expect(cli.stderr.toString()).toContain("assessment-synthesis");
      expect(await readFile(sourcePath)).toEqual(original);
      await expect(readdir(join(runtimeHome, "backups"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("rejects retired precomputed migration: serializes concurrent applies for the same live instruction file", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retired-precomputed-"));
    try {
      const homeDir = join(root, "home"), runtimeHome = join(root, "runtime"), draftDir = join(root, "draft");
      const sourcePath = join(homeDir, ".codex", "AGENTS.md");
      const original = Buffer.from("Unowned original bytes.\n");
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await writeFile(sourcePath, original);
      await writeMigrationDraft(draftDir, sourcePath, original.toString(), "<!-- gentlesmith-migration-preview target=codex -->\nUnsafe replacement\n");
      const invoke = (apply: boolean) => applyProfileMigration({ draftDir, target: "codex", runtimeHome, homeDir, apply });
      for (const apply of [false, true]) await expect(invoke(apply)).rejects.toThrow("Legacy precomputed migration is retired");
      const cli = runCoach(homeDir, runtimeHome, "migrate", "--from", draftDir, "--target", "codex", "--apply");
      expect(cli.exitCode).not.toBe(0);
      expect(cli.stderr.toString()).toContain("assessment-synthesis");
      expect(await readFile(sourcePath)).toEqual(original);
      await expect(readdir(join(runtimeHome, "backups"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("rejects retired precomputed migration: serializes apply and rollback operations for the same source", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-retired-precomputed-"));
    try {
      const homeDir = join(root, "home"), runtimeHome = join(root, "runtime"), draftDir = join(root, "draft");
      const sourcePath = join(homeDir, ".codex", "AGENTS.md");
      const original = Buffer.from("Unowned original bytes.\n");
      await mkdir(join(sourcePath, ".."), { recursive: true });
      await writeFile(sourcePath, original);
      await writeMigrationDraft(draftDir, sourcePath, original.toString(), "<!-- gentlesmith-migration-preview target=codex -->\nUnsafe replacement\n");
      const invoke = (apply: boolean) => applyProfileMigration({ draftDir, target: "codex", runtimeHome, homeDir, apply });
      for (const apply of [false, true]) await expect(invoke(apply)).rejects.toThrow("Legacy precomputed migration is retired");
      const cli = runCoach(homeDir, runtimeHome, "migrate", "--from", draftDir, "--target", "codex", "--apply");
      expect(cli.exitCode).not.toBe(0);
      expect(cli.stderr.toString()).toContain("assessment-synthesis");
      expect(await readFile(sourcePath)).toEqual(original);
      await expect(readdir(join(runtimeHome, "backups"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

});

function sha256(content: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

function extractPreviewSha(output: string): string {
  const value = output.match(/Preview SHA-256: ([a-f0-9]{64})/)?.[1];
  expect(value).toBeTruthy();
  return value!;
}

async function writeMigrationDraft(
  draftDir: string,
  sourcePath: string,
  source: string,
  preview: string,
): Promise<void> {
  await Bun.write(join(draftDir, "migration-previews", "codex.md"), preview);
  await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
    migrationPreviews: [{
      target: "codex",
      sourcePath,
      sourceSha256: sha256(source),
      strategy: "section-aware-persona",
    }],
  }));
}

function runCoach(homeDir: string, runtimeHome: string, ...args: string[]) {
  return runCoachWithPath(homeDir, runtimeHome, "", ...args);
}

function runCoachWithPath(homeDir: string, runtimeHome: string, path: string, ...args: string[]) {
  return Bun.spawnSync({
    cmd: [
      process.execPath,
      "run",
      join(import.meta.dir, "..", "bin", "distribute.ts"),
      "coach",
      ...args,
    ],
    env: { ...process.env, HOME: homeDir, GENTLESMITH_HOME: runtimeHome, PATH: path },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function seedVerifiedGentleAi(root: string, version = "2.1.6"): Promise<string> {
  const versionDir = join(root, "Cellar", "gentle-ai", version);
  const binaryDir = join(versionDir, "bin");
  await mkdir(binaryDir, { recursive: true });
  await Bun.write(join(binaryDir, "gentle-ai"), "#!/bin/sh\nexit 0\n");
  await chmod(join(binaryDir, "gentle-ai"), 0o755);
  await Bun.write(join(versionDir, "INSTALL_RECEIPT.json"), JSON.stringify({
    source: {
      tap: "gentleman-programming/tap",
      spec: "stable",
      versions: { stable: version },
    },
  }));
  return binaryDir;
}

async function writeSynthesizedMigrationDraft(
  draftDir: string,
  manifestTarget: string,
): Promise<void> {
  await mkdir(join(draftDir, "artifacts", "rules"), { recursive: true });
  await mkdir(join(draftDir, "previews"), { recursive: true });
  await Bun.write(join(draftDir, "gentlesmith.profile.yaml"), [
    "schemaVersion: 1",
    "name: synthesized-jarvis",
    "artifacts:",
    "  - ref: artifacts/rules/jarvis.md",
    "    exposure: embed",
    "targets:",
    `  ${manifestTarget}:`,
    "    adapter: markdown-managed-block",
    "",
  ].join("\n"));
  await Bun.write(join(draftDir, "artifacts", "rules", "jarvis.md"), [
    "---",
    "name: jarvis-persona",
    "type: rule",
    "description: Synthesized Jarvis persona.",
    "privacy: private",
    "---",
    "",
    "New Jarvis behavior.",
    "",
  ].join("\n"));
  await Bun.write(
    join(draftDir, "previews", `${manifestTarget}.md`),
    "## Rule: Jarvis Persona\n\nNew Jarvis behavior.\n",
  );
  await Bun.write(join(draftDir, "draft-review.json"), `${JSON.stringify({
    draftSource: "assessment-synthesis",
    targets: [manifestTarget],
    migrationPreviews: [],
    appliedChanges: false,
  }, null, 2)}\n`);
}

async function writeStructuredPersonaMigrationDraft(
  draftDir: string,
  manifestTarget: string,
  artifacts: PersonaProofArtifact[] = [{
    id: "jarvis", type: "context", exposure: "embed", tags: ["persona"],
    body: "New structured Jarvis persona.",
  }],
  draftSource = "legacy-fallback",
): Promise<void> {
  await mkdir(join(draftDir, "artifacts"), { recursive: true });
  await mkdir(join(draftDir, "previews"), { recursive: true });
  await Bun.write(join(draftDir, "gentlesmith.profile.yaml"), [
    "schemaVersion: 1",
    "name: synthesized-jarvis",
    "artifacts:",
    ...artifacts.flatMap((artifact) => [
      `  - ref: artifacts/${artifact.type}/${artifact.ref ?? artifact.id}.md`,
      `    exposure: ${artifact.exposure}`,
    ]),
    "targets:",
    `  ${manifestTarget}:`,
    "    adapter: markdown-managed-block",
    "",
  ].join("\n"));
  for (const artifact of artifacts) {
    const path = join(draftDir, "artifacts", artifact.type, `${artifact.ref ?? artifact.id}.md`);
    await mkdir(join(path, ".."), { recursive: true });
    await Bun.write(path, [
      "---",
      `name: ${artifact.id}`,
      `type: ${artifact.type}`,
      "description: Structured desired behavior.",
      "privacy: private",
      ...(artifact.tags ? ["tags:", ...artifact.tags.map((tag) => `  - ${tag}`)] : []),
      "---",
      "",
      artifact.body,
      "",
    ].join("\n"));
  }
  await Bun.write(
    join(draftDir, "previews", `${manifestTarget}.md`),
    "## Context: Jarvis Persona\n\nNew structured Jarvis persona.\n",
  );
  await Bun.write(join(draftDir, "draft-review.json"), `${JSON.stringify({
    draftSource,
    ...(draftSource === "legacy-fallback" ? { desiredPersonaProof: {
      schemaVersion: 1,
      authority: "legacy-source-ref",
      sourceRef: "persona/jarvis",
      artifactRef: "artifacts/context/jarvis.md",
      sourceBodySha256: sha256(artifacts[0]!.body),
    } } : {}),
    targets: [manifestTarget],
    migrationPreviews: [],
    appliedChanges: false,
  }, null, 2)}\n`);
}

interface PersonaProofArtifact {
  id: string;
  ref?: string;
  type: "context" | "rule";
  exposure: "embed" | "mention" | "none";
  tags?: string[];
  body: string;
}

function verifiedGentleAiVersion(
  homeDir: string,
  version = "2.1.6",
): () => Promise<GentleAiVersionObservation> {
  return async () => ({
    status: "verified",
    version,
    provenance: { status: "verified", version, evidence: "homebrew-install-receipt" },
    sources: [{
      path: join(homeDir, "bin", "gentle-ai"),
      sha256: `verified-${version}`,
      identityKey: "binary:gentle-ai",
    }],
  });
}

async function claudeOrphanFixture(
  root: string,
  name: string,
  options: { fragmentSource?: "local" | "package" } = {},
) {
  const base = join(root, name);
  const homeDir = join(base, "home");
  const runtimeHome = join(base, "runtime");
  const draftDir = join(base, "draft");
  const sourcePath = join(homeDir, ".claude", "CLAUDE.md");
  const packageRoot = join(base, "package");
  await writeStructuredPersonaMigrationDraft(draftDir, "claude");
  await writeInstalledTarget(runtimeHome, "claude", sourcePath, "local-owner");
  await seedRuntimePersonaAuthority(runtimeHome, packageRoot, options.fragmentSource ?? "package");
  await mkdir(join(sourcePath, ".."), { recursive: true });
  await Bun.write(sourcePath, "<!-- gentle-ai:persona -->\nold\n<!-- /gentle-ai:persona -->\n");
  await mkdir(join(homeDir, ".gentle-ai"), { recursive: true });
  await Bun.write(join(homeDir, ".gentle-ai", "state.json"), `${JSON.stringify({
    installed_agents: ["claude-code"], persona: "custom",
  })}\n`);
  return {
    input: {
      draftDir,
      target: "claude",
      runtimeHome,
      packageRoot,
      homeDir,
      loadInstalledTarget: trustedTargetLoader(runtimeHome, sourcePath, "local-owner"),
      gentleAiVersionObserver: verifiedGentleAiVersion(homeDir),
    },
    packageRoot,
  };
}

async function seedRuntimePersonaAuthority(
  runtimeHome: string,
  packageRoot: string,
  fragmentSource: "local" | "package",
): Promise<void> {
  await mkdir(join(runtimeHome, "profiles"), { recursive: true });
  await Bun.write(join(runtimeHome, "profiles", "local-owner.yaml"),
    "name: local-owner\ninclude:\n  - persona/jarvis\n");
  const fragmentRoot = fragmentSource === "local"
    ? join(runtimeHome, "fragments-local") : join(packageRoot, "fragments");
  await mkdir(join(fragmentRoot, "persona"), { recursive: true });
  await Bun.write(join(fragmentRoot, "persona", "jarvis.md"), "New structured Jarvis persona.\n");
}

async function precomputedClaudePersonaFixture(root: string) {
  const base = join(root, "legacy");
  const homeDir = join(base, "home");
  const runtimeHome = join(base, "runtime");
  const draftDir = join(base, "draft");
  const sourcePath = join(homeDir, ".claude", "CLAUDE.md");
  const original = "<!-- gentle-ai:persona -->\nold\n<!-- /gentle-ai:persona -->\n";
  await mkdir(join(sourcePath, ".."), { recursive: true });
  await mkdir(join(draftDir, "migration-previews"), { recursive: true });
  await Bun.write(sourcePath, original);
  await Bun.write(
    join(draftDir, "migration-previews", "claude.md"),
    "<!-- gentlesmith-migration-preview target=claude -->\nreplacement\n",
  );
  await Bun.write(join(draftDir, "draft-review.json"), JSON.stringify({
    migrationPreviews: [{
      target: "claude",
      sourcePath,
      sourceSha256: sha256(original),
      strategy: "marked-persona",
    }],
  }));
  return { draftDir, runtimeHome, homeDir, sourcePath };
}

async function writeInstalledTarget(
  runtimeHome: string,
  target: string,
  destination: string,
  profile = "legacy-placeholder",
): Promise<void> {
  await mkdir(join(runtimeHome, "targets"), { recursive: true });
  await createTargetDefinition(runtimeHome, target, Buffer.from([
    `agent: ${target}`,
    `profile: ${profile}`,
    `destination: ${JSON.stringify(destination)}`,
    "mode: prepend",
    "enabled: true",
    "",
  ].join("\n")));
}

async function migrationGuardFixture(root: string, name: string, manifestTarget = "codex") {
  const base = join(root, name);
  const homeDir = join(base, "home");
  const runtimeHome = join(base, "runtime");
  const draftDir = join(base, "draft");
  const sourcePath = join(homeDir, ".codex", "AGENTS.md");
  await writeSynthesizedMigrationDraft(draftDir, manifestTarget);
  await mkdir(join(sourcePath, ".."), { recursive: true });
  await Bun.write(sourcePath, "Current instructions.\n");
  return { homeDir, runtimeHome, draftDir, sourcePath };
}

async function synthesizedSourceFixture(root: string, name: string, source: string) {
  const fixture = await migrationGuardFixture(root, name);
  await writeInstalledTarget(fixture.runtimeHome, "codex", fixture.sourcePath);
  await Bun.write(fixture.sourcePath, source);
  return fixture;
}

function trustedTargetLoader(runtimeHome: string, sourcePath: string, profile = "legacy-placeholder") {
  return async (target: string) => ({
    name: target,
    path: join(runtimeHome, "targets", `${target}.yaml`),
    agent: target,
    profile,
    destination: sourcePath,
    mode: "prepend",
    enabled: true,
  });
}
