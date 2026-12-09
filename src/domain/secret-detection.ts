export type SecretKind =
  | "inline-assignment"
  | "openai-key"
  | "github-token"
  | "aws-access-key"
  | "private-key"
  | "bearer-token"
  | "url-credentials";

/** Offsets are zero-based and end-exclusive over the secret value; line is one-based. */
export interface SecretFinding {
  kind: SecretKind;
  line: number;
  start: number;
  end: number;
  message: string;
}

export interface RedactionResult {
  text: string;
  counts: Partial<Record<SecretKind, number>>;
  homePaths: number;
}

const SAFE_SECRET_REFERENCE = /^(?:\$\{env:[A-Z_][A-Z0-9_]*\}|\$\{[A-Z_][A-Z0-9_]*\}|\$[A-Z_][A-Z0-9_]*|<redacted>|\*+)$/i;
const INLINE_ASSIGNMENT = /\b[A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)\b["']?\s*[:=]\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s,;]+))/gi;
// An empty quoted value fails both quoted alternatives and falls through to the unquoted one as a bare quote pair.
const QUOTES_ONLY = /^["']*$/;
// A token prefix may follow "_" or "-" (`srv_ghp_…`), which \b treats as part of the word;
// only a letter or digit before it means the prefix is inside an ordinary word.
const LITERALS: Array<[SecretKind, RegExp]> = [
  ["openai-key", /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/gi],
  ["github-token", /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/gi],
  ["aws-access-key", /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}\b/gi],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)?/gi],
  ["bearer-token", /\bBearer\s+([A-Za-z0-9._~+\/-]{16,})/gi],
  ["url-credentials", /[a-z][a-z0-9+.-]*:\/\/([^/\s:@]+:[^@\s/]+)@/gi],
];

export function detectSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const match of text.matchAll(INLINE_ASSIGNMENT)) {
    const value = match[1] ?? match[2] ?? match[3];
    if ((match[3] !== undefined && QUOTES_ONLY.test(value)) || SAFE_SECRET_REFERENCE.test(value)) continue;
    const start = match.index! + match[0].lastIndexOf(value);
    findings.push(finding(text, "inline-assignment", start, start + value.length));
  }
  for (const [kind, pattern] of LITERALS) {
    for (const match of text.matchAll(pattern)) {
      const value = match[1] ?? match[0];
      const start = match.index! + match[0].indexOf(value);
      findings.push(finding(text, kind, start, start + value.length));
    }
  }
  return findings.sort((left, right) => left.start - right.start || right.end - left.end);
}

export function redactSecrets(text: string, context: { homeDir: string }): RedactionResult {
  const counts: Partial<Record<SecretKind, number>> = {};
  let redacted = "";
  let cursor = 0;
  for (const item of detectSecrets(text)) {
    if (item.start < cursor) continue;
    redacted += `${text.slice(cursor, item.start)}[REDACTED:${item.kind}]`;
    cursor = item.end;
    counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  }
  redacted += text.slice(cursor);

  const home = context.homeDir.replace(/[\\/]+$/, "");
  if (!home) return { text: redacted, counts, homePaths: 0 };
  let homePaths = 0;
  const homePrefix = new RegExp(`(?<![\\w.~/-])${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![^/\\\\\\s"'\`)\\],;:])`, "g");
  redacted = redacted.replace(homePrefix, () => {
    homePaths++;
    return "~";
  });
  return { text: redacted, counts, homePaths };
}

function finding(text: string, kind: SecretKind, start: number, end: number): SecretFinding {
  const line = text.slice(0, start).split("\n").length;
  return { kind, line, start, end, message: `Possible ${kind} secret on line ${line}` };
}
