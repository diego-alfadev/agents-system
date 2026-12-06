import { describe, expect, test } from "bun:test";
import { detectSecrets, redactSecrets } from "../src/domain/secret-detection";

const OPENAI = "sk-proj-abcdefghijklmnopqrstuvwxyz012345";
const GITHUB = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const AWS = "AKIAABCDEFGHIJKLMNOP";
const BEARER = "abcdefghijklmnop.qrstuvwxyz";
const URL_CREDS = "admin:hunter2pass";
const INLINE = "raw-secret-value";
const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAzzz\n-----END RSA PRIVATE KEY-----";

const SAMPLE = [
  "# header",
  `API_TOKEN=${INLINE}`,
  `use ${OPENAI} here`,
  `gh: ${GITHUB}`,
  `aws ${AWS}`,
  `Authorization: Bearer ${BEARER}`,
  `db postgres://${URL_CREDS}@db.example.com/app`,
  PEM,
].join("\n");

describe("secret detection", () => {
  test("detects each secret kind on its one-based line", () => {
    const findings = detectSecrets(SAMPLE).map(({ line, kind }) => ({ line, kind }));
    expect(findings).toEqual(expect.arrayContaining([
      { line: 2, kind: "inline-assignment" },
      { line: 3, kind: "openai-key" },
      { line: 4, kind: "github-token" },
      { line: 5, kind: "aws-access-key" },
      { line: 6, kind: "bearer-token" },
      { line: 7, kind: "url-credentials" },
      { line: 8, kind: "private-key" },
    ]));
  });

  test("reports the span of the secret value", () => {
    const [finding] = detectSecrets(`x\nPASSWORD="${INLINE}"`);
    expect(finding).toMatchObject({ kind: "inline-assignment", line: 2 });
    expect(`x\nPASSWORD="${INLINE}"`.slice(finding.start, finding.end)).toBe(INLINE);
  });

  test("does not flag environment references", () => {
    const text = [
      "TOKEN=$GITHUB_TOKEN",
      "API_KEY=${OPENAI_API_KEY}",
      'SECRET: "${env:MY_SECRET}"',
      "PASSWORD=<redacted>",
      "CREDENTIALS=****",
    ].join("\n");
    expect(detectSecrets(text)).toEqual([]);
  });

  test("never exposes the secret value in findings", () => {
    const serialized = JSON.stringify(detectSecrets(SAMPLE));
    for (const secret of [INLINE, OPENAI, GITHUB, AWS, BEARER, URL_CREDS, "MIIEowIBAAKCAQEAzzz"]) {
      expect(serialized).not.toContain(secret);
    }
    for (const finding of detectSecrets(SAMPLE)) {
      expect(finding.message).toContain(`line ${finding.line}`);
    }
  });
});

describe("secret redaction", () => {
  test("replaces secret values with kind markers and counts them", () => {
    const result = redactSecrets(SAMPLE, { homeDir: "/Users/someone" });
    for (const secret of [INLINE, OPENAI, GITHUB, AWS, BEARER, URL_CREDS, "MIIEowIBAAKCAQEAzzz"]) {
      expect(result.text).not.toContain(secret);
    }
    expect(result.text).toContain("API_TOKEN=[REDACTED:inline-assignment]");
    expect(result.text).toContain("Bearer [REDACTED:bearer-token]");
    expect(result.text).toContain("postgres://[REDACTED:url-credentials]@db.example.com/app");
    expect(result.text).toContain("[REDACTED:private-key]");
    expect(result.counts).toEqual({
      "inline-assignment": 1,
      "openai-key": 1,
      "github-token": 1,
      "aws-access-key": 1,
      "bearer-token": 1,
      "url-credentials": 1,
      "private-key": 1,
    });
    expect(result.homePaths).toBe(0);
  });

  test("redacts an overlapping assignment and literal once", () => {
    const result = redactSecrets(`OPENAI_API_KEY=${OPENAI}`, { homeDir: "/Users/someone" });
    expect(result.text).not.toContain(OPENAI);
    expect(result.text.match(/\[REDACTED:/g)).toHaveLength(1);
  });

  test("rewrites the home prefix in absolute paths, including JSON strings", () => {
    const json = JSON.stringify({ path: "/Users/diego/.claude/CLAUDE.md", root: "/Users/diego" });
    const text = [
      "file /Users/diego/projects/app/AGENTS.md",
      json,
      "other /Users/diegoalt/notes.md",
      "nested /opt/Users/diego/x",
      "system /etc/hosts",
    ].join("\n");
    const result = redactSecrets(text, { homeDir: "/Users/diego" });
    expect(result.text).toBe([
      "file ~/projects/app/AGENTS.md",
      JSON.stringify({ path: "~/.claude/CLAUDE.md", root: "~" }),
      "other /Users/diegoalt/notes.md",
      "nested /opt/Users/diego/x",
      "system /etc/hosts",
    ].join("\n"));
    expect(result.homePaths).toBe(3);
    expect(result.counts).toEqual({});
  });

  test("leaves text unchanged when the home directory is the filesystem root", () => {
    expect(redactSecrets("/etc/hosts", { homeDir: "/" })).toEqual({ text: "/etc/hosts", counts: {}, homePaths: 0 });
  });

  test("an empty quoted value is not a secret", () => {
    expect(detectSecrets(`PASSWORD=""\nAPI_TOKEN: ''`)).toEqual([]);
  });
});
