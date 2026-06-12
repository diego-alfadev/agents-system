import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
      await Bun.write(sourcePath, source);
      const fakeOpenCode = join(fakeBin, "opencode");
      await Bun.write(fakeOpenCode, [
        "#!/bin/sh",
        `printf '%s\\n' '${JSON.stringify({
          type: "text",
          part: { type: "text", text: "## Executive assessment\\n\\nKeep the portable core small." },
        })}'`,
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
          "--engine",
          "opencode",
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
      await Bun.write(fakeGemini, "#!/bin/sh\nprintf '## Executive assessment\\n\\nRetry succeeded.\\n'\n");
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
