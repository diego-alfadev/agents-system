import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const completeProposal = [
  "GENTLESMITH_PROBE_OK",
  "## Executive assessment",
  "Keep the portable core small.",
  "## Confirmed current state",
  "Confirmed.",
  "## Differences from the user's understanding",
  "None.",
  "## Conflicts and duplication",
  "None.",
  "## Desired-state gaps",
  "None.",
  "## Proposed source of truth",
  "Portable core.",
  "## Proposed modular changes",
  "No live writes.",
  "## Capabilities and target-specific exceptions",
  "Preserve them.",
  "## Safe migration sequence",
  "Review.",
  "## Missing evidence and questions",
  "None.",
].join("\n\n");

describe("coach assessment CLI", () => {
  test("writes an isolated assessment bundle from explicit interview answers", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-assess-cli-"));
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const fakeBin = join(root, "bin");
    const outDir = join(root, "assessment");
    const sourcePath = join(home, ".codex", "AGENTS.md");
    const source = "## Rules\n\nAlways verify.\n";

    try {
      await mkdir(join(home, ".codex"), { recursive: true });
      await mkdir(workspace, { recursive: true });
      await mkdir(fakeBin, { recursive: true });
      await mkdir(join(home, ".gentlesmith"), { recursive: true });
      await Bun.write(sourcePath, source);
      await Bun.write(join(home, ".gentlesmith", "engine.yaml"), [
        "engine: opencode",
        "model: opencode/test-model",
        "posture: balanced",
        "risk: standard",
        "configuredAt: 2026-06-13T00:00:00.000Z",
        "",
      ].join("\n"));
      const fakeOpenCode = join(fakeBin, "opencode");
      const openCodeOutput = Buffer.from([
        JSON.stringify({
          type: "text",
          part: { type: "text", text: completeProposal },
        }),
        JSON.stringify({
          type: "step_finish",
          part: { tokens: { input: 100, output: 25, total: 125 } },
        }),
      ].join("\n")).toString("base64");
      await Bun.write(fakeOpenCode, [
        "#!/bin/sh",
        `printf '%s' '${openCodeOutput}' | base64 -d`,
        "printf '\\n'",
        "",
      ].join("\n"));
      await chmod(fakeOpenCode, 0o755);

      const result = Bun.spawnSync({
        cmd: [
          "bun",
          "run",
          join(import.meta.dir, "..", "bin", "distribute.ts"),
          "coach",
          "assess",
          "--current",
          "One copied global setup",
          "--goal",
          "One portable modular core",
          "--boundary",
          "Do not modify live files",
          "--no-profiles",
          "--out",
          outDir,
        ],
        cwd: workspace,
        env: {
          ...process.env,
          HOME: home,
          GENTLESMITH_HOME: join(home, ".gentlesmith"),
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("Assessment proposal completed");
      expect(result.stdout.toString()).toContain("quality recommended · strong review required");
      expect(result.stdout.toString()).toContain("125 tokens");
      expect(result.stdout.toString()).toMatch(/Redacted before sending to the engine: 0 secret values · [1-9]\d* home paths?\n/);
      const run = JSON.parse(await readFile(join(outDir, "run-metadata.json"), "utf8"));
      expect(run.redactions.secrets).toEqual({});
      expect(run.redactions.homePaths).toBeGreaterThan(0);
      expect(await readFile(join(outDir, "agent-proposal.md"), "utf8")).toContain("Keep the portable core small.");
      expect(await readFile(sourcePath, "utf8")).toBe(source);
      const context = JSON.parse(await readFile(join(outDir, "assessment-context.json"), "utf8"));
      expect(context.intent).toMatchObject({
        desiredState: "One portable modular core",
        includeProfileSuggestions: false,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("retries an existing bundle without repeating the interview", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-assess-retry-"));
    const sourceBundle = join(root, "failed");
    const retryBundle = join(root, "retry");
    const fakeBin = join(root, "bin");

    try {
      await mkdir(sourceBundle, { recursive: true });
      await mkdir(fakeBin, { recursive: true });
      await Bun.write(join(sourceBundle, "assessment-context.json"), JSON.stringify({
        intent: {
          believedCurrentState: "Copied setup",
          desiredState: "Portable setup",
          boundaries: ["No live writes"],
          includeProfileSuggestions: false,
        },
        scan: {
          cwd: root,
          homeDir: root,
          candidates: [],
          capabilities: [],
          warnings: [],
          nextAction: {
            kind: "browse-manual",
            command: "gentlesmith browse",
            note: "Choose manually.",
          },
        },
      }));
      const fakeGemini = join(fakeBin, "gemini");
      const geminiOutput = Buffer.from(
        completeProposal.replace("Keep the portable core small.", "Retry succeeded."),
      ).toString("base64");
      await Bun.write(fakeGemini, `#!/bin/sh\nprintf '%s' '${geminiOutput}' | base64 -d\nprintf '\\n'\n`);
      await chmod(fakeGemini, 0o755);

      const result = Bun.spawnSync({
        cmd: [
          "bun",
          "run",
          join(import.meta.dir, "..", "bin", "distribute.ts"),
          "coach",
          "assess",
          "--from",
          sourceBundle,
          "--engine",
          "gemini",
          "--model",
          "gemini-test",
          "--out",
          retryBundle,
        ],
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(result.exitCode).toBe(0);
      expect(await readFile(join(retryBundle, "agent-proposal.md"), "utf8")).toContain("Retry succeeded.");
      const context = JSON.parse(await readFile(join(retryBundle, "assessment-context.json"), "utf8"));
      expect(context.intent.desiredState).toBe("Portable setup");

      const conflicting = Bun.spawnSync({
        cmd: [
          "bun", "run", join(import.meta.dir, "..", "bin", "distribute.ts"),
          "coach", "assess", "--from", sourceBundle, "--engine", "gemini", "--model", "gemini-test",
          "--goal", "A different goal", "--boundary", "Tighter boundary",
          "--out", join(root, "conflicting"),
        ],
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(conflicting.exitCode).not.toBe(0);
      expect(conflicting.stderr.toString()).toContain("--from reuses the saved intent");
      expect(conflicting.stderr.toString()).toContain("--goal");
      expect(conflicting.stderr.toString()).toContain("--boundary");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("surfaces the engine diagnostic when the failed attempt cannot be saved", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-assess-engine-failure-"));
    const sourceBundle = join(root, "failed");
    const occupied = join(root, "occupied");
    const fakeBin = join(root, "bin");

    try {
      await mkdir(sourceBundle, { recursive: true });
      await mkdir(occupied, { recursive: true });
      await mkdir(fakeBin, { recursive: true });
      await Bun.write(join(sourceBundle, "assessment-context.json"), JSON.stringify({
        intent: { believedCurrentState: "Copied", desiredState: "Portable", boundaries: [], includeProfileSuggestions: false },
        scan: {
          cwd: root, homeDir: root, candidates: [], capabilities: [], warnings: [],
          nextAction: { kind: "browse-manual", command: "gentlesmith browse", note: "Choose manually." },
        },
      }));
      const fakeGemini = join(fakeBin, "gemini");
      await Bun.write(fakeGemini, "#!/bin/sh\nprintf '  \\n' >&2\nprintf 'Quota exhausted for this account\\n'\nexit 1\n");
      await chmod(fakeGemini, 0o755);

      const result = Bun.spawnSync({
        cmd: [
          "bun", "run", join(import.meta.dir, "..", "bin", "distribute.ts"),
          "coach", "assess", "--from", sourceBundle, "--engine", "gemini", "--model", "gemini-test",
          "--out", occupied,
        ],
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("Quota exhausted for this account");
      expect(result.stderr.toString()).toContain("could not be saved");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves generated output when strict assessment validation fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-assess-invalid-"));
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const fakeBin = join(root, "bin");
    const outDir = join(root, "assessment");
    const rawProposal = JSON.stringify({
      schemaVersion: 1,
      assessment: {
        executiveAssessment: "GENTLESMITH_PROBE_OK",
        confirmedCurrentState: "wrong nesting",
      },
    });

    try {
      await mkdir(join(home, ".gentlesmith"), { recursive: true });
      await mkdir(workspace, { recursive: true });
      await mkdir(fakeBin, { recursive: true });
      await Bun.write(join(home, ".gentlesmith", "engine.yaml"), [
        "engine: opencode",
        "model: opencode/test-model",
        "posture: balanced",
        "risk: standard",
        "configuredAt: 2026-06-13T00:00:00.000Z",
        "",
      ].join("\n"));
      const fakeOpenCode = join(fakeBin, "opencode");
      const openCodeOutput = Buffer.from(JSON.stringify({
        type: "text",
        part: { type: "text", text: rawProposal },
      })).toString("base64");
      await Bun.write(fakeOpenCode, [
        "#!/bin/sh",
        `printf '%s' '${openCodeOutput}' | base64 -d`,
        "printf '\\n'",
        "",
      ].join("\n"));
      await chmod(fakeOpenCode, 0o755);

      const result = Bun.spawnSync({
        cmd: [
          "bun", "run", join(import.meta.dir, "..", "bin", "distribute.ts"),
          "coach", "assess",
          "--current", "One copied global setup",
          "--goal", "One portable modular core",
          "--no-profiles",
          "--out", outDir,
        ],
        cwd: workspace,
        env: {
          ...process.env,
          HOME: home,
          GENTLESMITH_HOME: join(home, ".gentlesmith"),
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(result.exitCode).not.toBe(0);
      const saved = await readFile(join(outDir, "agent-proposal.md"), "utf8");
      expect(saved).toContain(rawProposal);
      expect(saved).toContain("Validation error:");
      expect(saved).not.toContain("# Assessment not generated");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
