import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

type PayloadFile = { bytes: Buffer; executable: boolean };
type Payload = Map<string, PayloadFile>;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const lines = (text: string) => text === "" ? [] : (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
const safePath = (path: string) => path.split("/").every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && ![".", ".."].includes(part));

/** Inspect both tar listings before reading any payload; never let tar extract paths. */
export function validateArchiveListing(namesText: string, typesText: string, expected: Payload) {
  const names = lines(namesText), types = lines(typesText), seen = new Set<string>();
  if (names.length !== types.length) throw Error("Archive listings disagree");
  const files: { path: string; executable: boolean }[] = [];
  names.forEach((name, index) => {
    if (seen.has(name)) throw Error(`Duplicate archive member: ${name}`);
    seen.add(name);
    const directory = name.endsWith("/");
    const clean = directory ? name.slice(0, -1) : name;
    if (!safePath(clean) || !(clean === "package" || clean.startsWith("package/"))) throw Error(`Unsafe archive member: ${name}`);
    const mode = types[index].slice(0, 10);
    if (!/^[-d][rwxStTs-]{9}$/.test(mode) || mode[0] !== (directory ? "d" : "-")) throw Error(`Unsupported archive member type: ${name}`);
    const path = clean.slice("package/".length);
    if (directory) {
      if (clean !== "package" && ![...expected.keys()].some(file => file.startsWith(path + "/"))) throw Error(`Unexpected directory: ${name}`);
      return;
    }
    const source = expected.get(path);
    if (!source) throw Error(`Unexpected package file: ${name}`);
    const executable = [3, 6, 9].some(position => /[xst]/.test(mode[position]));
    if (executable !== source.executable) throw Error(`Executable mode changed: ${path}`);
    files.push({ path, executable });
  });
  if (files.length !== expected.size) throw Error("Package is missing approved files");
  return files;
}

export function assertPayload(expected: Payload, actual: Payload) {
  if (actual.size !== expected.size) throw Error("Package payload file count changed");
  for (const [path, file] of expected) {
    const other = actual.get(path);
    if (!other || !file.bytes.equals(other.bytes) || file.executable !== other.executable) throw Error(`Package payload changed: ${path}`);
  }
}

/** Optional assets are coverage, not prerequisites for the committed core. */
export function packageCoverage(payload: Payload) {
  const skill = payload.has("skills/gentlesmith/SKILL.md");
  const reference = payload.has("skills/gentlesmith/references/cli-workflows.md");
  if (skill !== reference) throw Error("Incomplete Gentlesmith skill assets");
  return { guide: payload.has("bin/guide.ts"), agentSkill: skill };
}

async function publicPayload(root: string) {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const directories = new Set(["bin/", "src/", "fragments/", "presets/"]);
  const explicit = new Set([
    "profiles/blank.yaml", "profiles/jarvis.yaml", "profiles/surgical.yaml",
    ...["agents", "antigravity", "claude", "codex", "cursor", "opencode", "opencode-agents"].map(name => `targets/${name}.yaml`),
    "README.md", "PROFILE_V1.md", "SETUP.md", "DEMO.md", "GENTLE_AI_CONTRACT.md", "GENTLE_AI_VALUE_PROPOSITION.md", "ROADMAP.md",
    "skills/gentlesmith/SKILL.md", "skills/gentlesmith/references/cli-workflows.md",
  ]);
  if (!Array.isArray(manifest.files) || manifest.files.some((path: unknown) => typeof path !== "string" || !(directories.has(path) || explicit.has(path)))) {
    throw Error("Package allowlist requires review; private/local surfaces are not approved");
  }
  const payload: Payload = new Map();
  async function visit(path: string): Promise<void> {
    if (!safePath(path) || path.split("/").some(part => part.startsWith("."))) throw Error(`Unsupported public path: ${path}`);
    const file = join(root, path), info = await lstat(file);
    if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) await visit(`${path}/${name}`);
    } else if (info.isFile()) {
      payload.set(path, { bytes: await readFile(file), executable: Boolean(info.mode & 0o111) });
    } else throw Error(`Public payload must not contain links or special files: ${path}`);
  }
  for (const path of ["package.json", ...manifest.files]) await visit(path.replace(/\/$/, ""));
  // Package managers include a root license automatically, even outside `files`.
  for (const name of await readdir(root)) if (/^licen[cs]e(?:[._-].*)?$/i.test(name)) await visit(name);
  for (const path of ["bin/distribute.ts", "profiles/jarvis.yaml", "targets/claude.yaml", "targets/codex.yaml", "targets/opencode.yaml"]) {
    if (!payload.has(path)) throw Error(`Required current product surface is missing: ${path}`);
  }
  return { manifest, payload, coverage: packageCoverage(payload) };
}

async function smoke() {
  if (process.argv.length > 2) throw Error("Usage: bun run pack:smoke (no arguments)");
  const sourceRoot = await realpath(resolve(import.meta.dir, ".."));
  const tar = Bun.which("tar");
  if (!tar) throw Error("pack:smoke requires tar; no tool will be installed automatically");
  const source = await publicPayload(sourceRoot);
  const dependencyRoot = await realpath(join(sourceRoot, "node_modules"));
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-package-smoke-")));
  await chmod(root, 0o700);
  try {
    const home = join(root, "home"), runtime = join(root, "absent-runtime"), archiveDir = join(root, "archive"), unpacked = join(root, "unpacked");
    for (const directory of [home, archiveDir, unpacked, join(root, "cache"), join(root, "tmp")]) await mkdir(directory);
    const env = {
      HOME: home, GENTLESMITH_HOME: runtime, PATH: process.env.PATH ?? "",
      TMPDIR: join(root, "tmp"), XDG_CACHE_HOME: join(root, "cache"), BUN_INSTALL_CACHE_DIR: join(root, "cache"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "", NO_COLOR: "1",
    };
    const invoke = (cmd: string[], cwd = root, childEnv = env, expectedExit = 0) => {
      const result = Bun.spawnSync({ cmd, cwd, env: childEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      if (result.exitCode !== expectedExit) throw Error(`Smoke command failed (${result.exitCode}): ${cmd[0]} ${cmd.slice(1).join(" ")}\n${result.stderr.toString()}`);
      if (result.stderr.length) throw Error(`Unexpected smoke diagnostics: ${result.stderr.toString()}`);
      return result.stdout;
    };
    // Explicit pack only: no lifecycle scripts, dependency installation or network fallback.
    const packed = Bun.spawnSync({ cmd: [process.execPath, "pm", "pack", "--ignore-scripts", "--destination", archiveDir], cwd: sourceRoot, env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    if (packed.exitCode !== 0) throw Error(`Pack failed (${packed.exitCode}): ${packed.stderr.toString()}`);
    const archives = await readdir(archiveDir);
    if (archives.length !== 1 || !archives[0].endsWith(".tgz")) throw Error("Expected exactly one package tarball");
    const archive = join(archiveDir, archives[0]);
    const members = validateArchiveListing(invoke([tar, "-tzf", archive]).toString(), invoke([tar, "-tvzf", archive]).toString(), source.payload);
    const archived: Payload = new Map();
    for (const member of members) {
      const bytes = invoke([tar, "-xOf", archive, `package/${member.path}`]);
      archived.set(member.path, { bytes, executable: member.executable });
    }
    assertPayload(source.payload, archived);
    // Materialize only byte-compared regular files ourselves, never archive-supplied paths/links.
    for (const [path, file] of archived) {
      const destination = join(unpacked, path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, file.bytes, { flag: "wx", mode: file.executable ? 0o700 : 0o600 });
    }
    assertPayload(source.payload, (await publicPayload(unpacked)).payload);
    const entry = join(unpacked, "bin/distribute.ts");
    const cliEnv = { ...env, PATH: "", NODE_PATH: dependencyRoot };
    const cli = (args: string[], path = entry, expectedExit = 0) =>
      invoke([process.execPath, "run", path, ...args], root, cliEnv, expectedExit).toString();
    for (const alias of ["--version", "version", "-v"]) {
      if (cli([alias]) !== `${source.manifest.version}\n`) throw Error(`Version alias differs: ${alias}`);
      const identity = JSON.parse(cli([alias, "--json"]));
      if (identity.name !== source.manifest.name || identity.version !== source.manifest.version || identity.packageRoot !== unpacked || identity.entrypoint !== entry || identity.entrypointSha256 !== digest(source.payload.get("bin/distribute.ts")!.bytes) || identity.sourceRevision !== "unknown") {
        throw Error(`Extracted package identity differs: ${alias}`);
      }
    }
    if (cli(["--help"]) !== cli(["--help"], join(sourceRoot, "bin/distribute.ts"))) throw Error("Extracted help differs from source");
    if (source.coverage.guide) {
      const guide = cli(["guide"], entry, 1);
      if (!guide.startsWith("The guide requires an interactive terminal. No files were changed.") || !guide.includes("persists preview bookkeeping")) throw Error("Extracted guide refusal differs");
    }
    if (existsSync(runtime) || (await readdir(home)).length !== 0) throw Error("Read-only smoke changed disposable runtime/HOME");
    assertPayload(source.payload, (await publicPayload(sourceRoot)).payload);
    console.log(JSON.stringify({
      status: "passed", package: `${source.manifest.name}@${source.manifest.version}`, files: archived.size,
      tarballSha256: digest(await readFile(archive)),
      checks: ["source/archive/extracted bytes and executability", "three plain and JSON version aliases", "source/extracted help parity", ...(source.coverage.guide ? ["non-TTY guide refusal"] : []), "source unchanged", "runtime absent and HOME empty"],
      coverage: {
        guide: source.coverage.guide ? "non-TTY refusal checked; no interactive trial" : "not included",
        agentSkill: source.coverage.agentSkill ? "packaged only; not activated or executed" : "not included",
      },
      dependencyProof: "existing checkout node_modules reused read-only; NOT a fresh standalone install",
      limitations: "No interactive deployment, vendor coexistence, behavioral improvement or hard sandbox proof; no lifecycle scripts, build, install or agent invocation.",
      temporaryFiles: "private external scratch removed on exit",
    }, null, 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) smoke().catch(error => { console.error(`Package smoke failed: ${error.message}`); process.exitCode = 1; });
