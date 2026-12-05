import { lstat, realpath, stat } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";

export type FilesystemCaseMode = "sensitive" | "insensitive" | "unknown";
export type FilesystemIdentityDiagnosticCode =
  | "dangling-symlink"
  | "escaping-symlink"
  | "final-symlink"
  | "outside-allowed-root"
  | "unknown-case-behavior"
  | "unresolved-allowed-root";

export interface FilesystemIdentityDiagnostic {
  code: FilesystemIdentityDiagnosticCode;
  severity: "warning" | "block";
  path: string;
}

export interface FilesystemIdentityInput {
  lexicalPath: string;
  home: string;
  cwd: string;
  caseMode: FilesystemCaseMode;
  allowedRoot?: string;
  semanticAliasIds?: readonly string[];
}

export interface FilesystemIdentitySnapshot {
  input: FilesystemIdentityInput;
  lexicalPath: string;
  absolutePath: string;
  exists: boolean;
  nearestExistingPath: string;
  realNearestExistingPath: string;
  suffixSegments: readonly string[];
  canonicalPath: string;
  comparisonPath: string;
  caseMode: FilesystemCaseMode;
  casePolicyVerified: boolean;
  inodeKey?: string;
  semanticAliasIds: readonly string[];
  resourceKeys: readonly string[];
  symlinkPaths: readonly string[];
  diagnostics: readonly FilesystemIdentityDiagnostic[];
  blocked: boolean;
}

export interface FilesystemIdentityRevalidation {
  valid: boolean;
  changedFields: readonly string[];
  current: FilesystemIdentitySnapshot;
}

export function primaryFilesystemResourceKey(
  resourceKeys: readonly string[],
): string | undefined {
  return [...resourceKeys].sort((left, right) =>
    resourceKeyPriority(left) - resourceKeyPriority(right) || compareText(left, right))[0];
}

export async function inspectFilesystemIdentity(
  input: FilesystemIdentityInput,
): Promise<FilesystemIdentitySnapshot> {
  const absolutePath = normalize(expandPath(input));
  const nearest = await findNearestExisting(absolutePath);
  const diagnostics: FilesystemIdentityDiagnostic[] = [];
  const allowedRoot = input.allowedRoot
    ? normalize(isAbsolute(input.allowedRoot) ? input.allowedRoot : resolve(input.cwd, input.allowedRoot))
    : undefined;
  const realAllowedRoot = allowedRoot
    ? await realpath(allowedRoot).catch(() => undefined)
    : undefined;

  if (allowedRoot && !realAllowedRoot) {
    diagnostics.push(block("unresolved-allowed-root", allowedRoot));
  }
  if (allowedRoot && !isWithin(allowedRoot, absolutePath)) {
    diagnostics.push(block("outside-allowed-root", absolutePath));
  }

  const symlinkPaths: string[] = [];
  for (const component of componentsTo(nearest.path, allowedRoot)) {
    const info = await lstat(component).catch(() => undefined);
    if (!info?.isSymbolicLink()) continue;
    symlinkPaths.push(component);
    const resolved = await realpath(component).catch(() => undefined);
    if (!resolved) {
      diagnostics.push(block("dangling-symlink", component));
    } else if (component === absolutePath) {
      diagnostics.push(block("final-symlink", component));
    } else if (realAllowedRoot && !isWithin(realAllowedRoot, resolved)) {
      diagnostics.push(block("escaping-symlink", component));
    }
  }

  if (input.caseMode === "unknown") {
    diagnostics.push({ code: "unknown-case-behavior", severity: "warning", path: absolutePath });
  }

  const realNearestExistingPath = await realpath(nearest.path).catch(() => nearest.path);
  const canonicalPath = normalize(join(realNearestExistingPath, ...nearest.suffix));
  const comparisonPath = input.caseMode === "sensitive"
    ? canonicalPath
    : canonicalPath.toLocaleLowerCase("en-US");
  const targetStat = nearest.exists
    ? await stat(nearest.path).catch(() => undefined)
    : undefined;
  const inodeKey = targetStat ? `inode:${targetStat.dev}:${targetStat.ino}` : undefined;
  const semanticAliasIds = [...new Set(input.semanticAliasIds ?? [])].sort(compareText);
  const resourceKeys = [
    ...(inodeKey ? [inodeKey] : []),
    `path:${comparisonPath}`,
    ...semanticAliasIds.map((id) => `alias:${id}`),
  ].sort(compareText);
  diagnostics.sort((left, right) => compareText(
    `${left.code}\0${left.path}`,
    `${right.code}\0${right.path}`,
  ));

  return {
    input: { ...input, semanticAliasIds },
    lexicalPath: input.lexicalPath,
    absolutePath,
    exists: nearest.exists,
    nearestExistingPath: nearest.path,
    realNearestExistingPath,
    suffixSegments: nearest.suffix,
    canonicalPath,
    comparisonPath,
    caseMode: input.caseMode,
    casePolicyVerified: input.caseMode !== "unknown",
    inodeKey,
    semanticAliasIds,
    resourceKeys,
    symlinkPaths,
    diagnostics,
    blocked: diagnostics.some(({ severity }) => severity === "block"),
  };
}

export async function revalidateFilesystemIdentity(
  snapshot: FilesystemIdentitySnapshot,
): Promise<FilesystemIdentityRevalidation> {
  const current = await inspectFilesystemIdentity(snapshot.input);
  const changedFields = ["canonicalPath", "exists", "inodeKey", "resourceKeys", "blocked"]
    .filter((field) => JSON.stringify(snapshot[field as keyof FilesystemIdentitySnapshot])
      !== JSON.stringify(current[field as keyof FilesystemIdentitySnapshot]));
  return { valid: changedFields.length === 0 && !current.blocked, changedFields, current };
}

function expandPath(input: FilesystemIdentityInput): string {
  const replacements: Array<[string, string]> = [
    ["${HOME}", input.home], ["$HOME", input.home], ["~", input.home],
    ["${CWD}", input.cwd], ["$CWD", input.cwd],
  ];
  let value = input.lexicalPath;
  for (const [token, replacement] of replacements) {
    if (value === token || value.startsWith(`${token}${sep}`)) {
      value = `${replacement}${value.slice(token.length)}`;
      break;
    }
  }
  return isAbsolute(value) ? value : resolve(input.cwd, value);
}

async function findNearestExisting(
  absolutePath: string,
): Promise<{ path: string; suffix: string[]; exists: boolean }> {
  let current = absolutePath;
  const suffix: string[] = [];
  while (true) {
    if (await lstat(current).then(() => true, () => false)) {
      return { path: current, suffix, exists: current === absolutePath };
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`No existing ancestor for ${absolutePath}`);
    suffix.unshift(basename(current));
    current = parent;
  }
}

function componentsTo(target: string, preferredRoot?: string): string[] {
  const root = preferredRoot && isWithin(preferredRoot, target)
    ? preferredRoot
    : parse(target).root;
  const parts = relative(root, target).split(sep).filter(Boolean);
  const result = [root];
  for (const part of parts) result.push(join(result.at(-1)!, part));
  return result;
}

function isWithin(root: string, candidate: string): boolean {
  const value = relative(root, candidate);
  return value === "" || (!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
}

function block(code: FilesystemIdentityDiagnosticCode, path: string): FilesystemIdentityDiagnostic {
  return { code, severity: "block", path };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function resourceKeyPriority(key: string): number {
  if (key.startsWith("inode:")) return 0;
  if (key.startsWith("path:")) return 1;
  return key.startsWith("alias:") ? 3 : 2;
}
