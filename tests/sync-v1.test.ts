import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const fixtureProfile = join(repoRoot, "tests", "fixtures", "profile-v1", "basic", "gentlesmith.profile.yaml");

function runSync(home: string, ...args: string[]) {
  return Bun.spawnSync({
    cmd: ["bun", "run", "bin/distribute.ts", "sync", ...args],
    cwd: repoRoot,
    env: { ...process.env, HOME: home, GENTLESMITH_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function writeTarget(
  home: string,
  name: string,
  destination: string,
  profile = fixtureProfile,
  mode: "managed-block" | "per-fragment" | "opencode-agent" = "managed-block",
): Promise<void> {
  await mkdir(join(home, "targets"), { recursive: true });
  await Bun.write(join(home, "targets", `${name}.yaml`), [
    `agent: ${mode === "opencode-agent" ? "opencode" : mode === "per-fragment" ? "cursor" : "codex"}`,
    `profile: ${JSON.stringify(profile)}`,
    `destination: ${JSON.stringify(destination)}`,
    `mode: ${mode}`,
    "enabled: true",
    "",
  ].join("\n"));
}

async function writeLegacyMarkerProfile(home: string, name: string, marker: string): Promise<void> {
  await writeLegacyProfile(home, name, ["# Unsafe payload", "", marker].join("\n"));
}

async function writeLegacyProfile(home: string, name: string, body: string): Promise<void> {
  await mkdir(join(home, "profiles"), { recursive: true });
  await mkdir(join(home, "fragments-local"), { recursive: true });
  await Bun.write(join(home, "profiles", `${name}.yaml`), [
    `name: ${name}`,
    "kind: developer",
    "include:",
    `  - ${name}`,
    "",
  ].join("\n"));
  await Bun.write(join(home, "fragments-local", `${name}.md`), `${body}\n`);
}

describe("Profile v1 sync", () => {
  test("renders a Profile v1 manifest to a read-only managed-block preview", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-sync-v1-"));
    try {
      const home = join(root, "home");
      const destination = join(root, "AGENTS.md");
      await mkdir(join(home, "targets"), { recursive: true });
      await Bun.write(join(home, "targets", "codex.yaml"), [
        "agent: codex",
        `profile: ${JSON.stringify(fixtureProfile)}`,
        `destination: ${JSON.stringify(destination)}`,
        "mode: managed-block",
        "enabled: true",
        "",
      ].join("\n"));

      const result = Bun.spawnSync({
        cmd: ["bun", "run", "bin/distribute.ts", "sync", "--target", "codex"],
        cwd: repoRoot,
        env: { ...process.env, HOME: home, GENTLESMITH_HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("profile:      jarvis-portable");
      expect(result.stderr.toString()).not.toContain("ERROR");

      expect(existsSync(destination)).toBe(false);
      const rendered = await readFile(join(home, ".last-rendered", "codex.md"), "utf8");
      expect(rendered).toContain("## Rule: Operating Safety");
      expect(rendered).toContain("## Workflow: Coolify Deploy");
      expect(rendered).toContain("## Skill Reference: Coolify Manager");
      expect(rendered).toContain("Use/load external skill `coolify-manager`");
      expect(rendered).not.toContain("# Gentlesmith Profile");
      expect(rendered).not.toContain("Portable Jarvis profile for coding agents.");
      expect(rendered).not.toContain("Deploy and verify Coolify apps safely.");
      expect(rendered).not.toContain("Requires skills:");
      expect(rendered).not.toContain("Requires capabilities:");
      expect(rendered).not.toContain("Context7 capability");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preflights every target before writing when a later destination is malformed", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-sync-atomic-"));
    try {
      const home = join(root, "home");
      const firstDestination = join(root, "first.md");
      const laterDestination = join(root, "later.md");
      const firstBefore = Buffer.from("first destination without a managed block\r\n", "utf8");
      const laterBefore = Buffer.from("<!-- gentle-ai:broken -->\nmalformed", "utf8");
      const firstPreview = Buffer.from("first preview sentinel\r\n", "utf8");
      const laterPreview = Buffer.from("later preview sentinel without newline", "utf8");
      await Bun.write(firstDestination, firstBefore);
      await Bun.write(laterDestination, laterBefore);
      await writeTarget(home, "a-valid", firstDestination);
      await writeTarget(home, "z-invalid", laterDestination);
      await mkdir(join(home, ".last-rendered"), { recursive: true });
      await Bun.write(join(home, ".last-rendered", "a-valid.md"), firstPreview);
      await Bun.write(join(home, ".last-rendered", "z-invalid.md"), laterPreview);

      const result = runSync(home);

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("malformed managed regions");
      expect(Buffer.from(await readFile(firstDestination))).toEqual(firstBefore);
      expect(Buffer.from(await readFile(laterDestination))).toEqual(laterBefore);
      expect(Buffer.from(await readFile(join(home, ".last-rendered", "a-valid.md")))).toEqual(firstPreview);
      expect(Buffer.from(await readFile(join(home, ".last-rendered", "z-invalid.md")))).toEqual(laterPreview);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects ownership markers in rendered payloads before preview or destination writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-sync-payload-"));
    try {
      const home = join(root, "home");
      const destination = join(root, "AGENTS.md");
      const profileDir = join(root, "profile");
      const profile = join(profileDir, "gentlesmith.profile.yaml");
      const destinationBefore = Buffer.from("destination sentinel\r\n", "utf8");
      const previewBefore = Buffer.from("preview sentinel", "utf8");
      await mkdir(join(profileDir, "artifacts"), { recursive: true });
      await Bun.write(profile, [
        "schemaVersion: 1",
        "name: marker-payload",
        "artifacts:",
        "  - ref: artifacts/rule.md",
        "    exposure: embed",
        "targets:",
        "  payload:",
        "    adapter: markdown-managed-block",
        "",
      ].join("\n"));
      await Bun.write(join(profileDir, "artifacts", "rule.md"), [
        "---",
        "name: unsafe",
        "type: rule",
        "description: Contains an ownership marker for isolation testing.",
        "privacy: public",
        "---",
        "",
        "# Unsafe marker payload",
        "",
        "<!-- BEGIN:SYNAPTIC -->",
        "",
      ].join("\n"));
      await Bun.write(destination, destinationBefore);
      await writeTarget(home, "payload", destination, profile);
      await mkdir(join(home, ".last-rendered"), { recursive: true });
      await Bun.write(join(home, ".last-rendered", "payload.md"), previewBefore);

      const result = runSync(home, "--target", "payload");

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("rendered payload contains ownership marker");
      expect(Buffer.from(await readFile(destination))).toEqual(destinationBefore);
      expect(Buffer.from(await readFile(join(home, ".last-rendered", "payload.md")))).toEqual(previewBefore);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a later per-fragment marker payload before any sync writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-sync-fragment-payload-"));
    try {
      const home = join(root, "home");
      const firstDestination = join(root, "first.md");
      const laterDestination = join(root, "rules");
      const firstBefore = Buffer.from("first destination sentinel\r\n", "utf8");
      const directorySentinel = Buffer.from("directory sentinel without newline", "utf8");
      const firstPreview = Buffer.from("first preview sentinel\r\n", "utf8");
      const laterPreview = Buffer.from("later preview sentinel", "utf8");
      await Bun.write(firstDestination, firstBefore);
      await mkdir(laterDestination, { recursive: true });
      await Bun.write(join(laterDestination, "sentinel.txt"), directorySentinel);
      await writeLegacyMarkerProfile(home, "unsafe-fragment", "<!-- gentle-ai:persona -->");
      await writeTarget(home, "a-valid", firstDestination);
      await writeTarget(home, "z-invalid", laterDestination, "unsafe-fragment", "per-fragment");
      await mkdir(join(home, ".last-rendered"), { recursive: true });
      await Bun.write(join(home, ".last-rendered", "a-valid.md"), firstPreview);
      await Bun.write(join(home, ".last-rendered", "z-invalid.md"), laterPreview);

      const result = runSync(home);

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("rendered payload contains ownership marker");
      expect(Buffer.from(await readFile(firstDestination))).toEqual(firstBefore);
      expect(Buffer.from(await readFile(join(laterDestination, "sentinel.txt")))).toEqual(directorySentinel);
      expect(existsSync(join(laterDestination, "unsafe-fragment.mdc"))).toBe(false);
      expect(Buffer.from(await readFile(join(home, ".last-rendered", "a-valid.md")))).toEqual(firstPreview);
      expect(Buffer.from(await readFile(join(home, ".last-rendered", "z-invalid.md")))).toEqual(laterPreview);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects OpenCode marker payloads before config or preview writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-sync-opencode-payload-"));
    try {
      const home = join(root, "home");
      const destination = join(root, "opencode.json");
      const destinationBefore = Buffer.from('{"existing":true}\n', "utf8");
      const previewBefore = Buffer.from("OpenCode preview sentinel", "utf8");
      await Bun.write(destination, destinationBefore);
      await writeLegacyMarkerProfile(home, "unsafe-opencode", "<!-- BEGIN:SYNAPTIC -->");
      await writeTarget(home, "opencode", destination, "unsafe-opencode", "opencode-agent");
      await mkdir(join(home, ".last-rendered"), { recursive: true });
      await Bun.write(join(home, ".last-rendered", "opencode.md"), previewBefore);

      const result = runSync(home, "--target", "opencode");

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("rendered payload contains ownership marker");
      expect(Buffer.from(await readFile(destination))).toEqual(destinationBefore);
      expect(Buffer.from(await readFile(join(home, ".last-rendered", "opencode.md")))).toEqual(previewBefore);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
