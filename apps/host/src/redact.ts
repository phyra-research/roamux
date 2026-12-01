/**
 * Best-effort secret redaction for approval previews (#140, CLAUDE.md §3.4).
 *
 * An approval prompt shows the user exactly what the agent wants to run or
 * write, and that preview crosses the wire. Commands and diffs routinely contain
 * tokens (`GITHUB_TOKEN=… gh …`, `curl -H "Authorization: Bearer …"`, a `.env`
 * edit), so every string in a permission request is passed through here on the
 * host BEFORE it is sent. This is a safety net for obvious secrets, not a
 * guarantee — it errs toward over-redacting.
 */

export const REDACTED = "[REDACTED]"

/** Env/var names that look like they hold a secret. */
const SECRET_WORD =
  "(?:TOKEN|SECRET|PASSWORD|PASSWD|PWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|AUTH|SESSION|COOKIE|DSN)"
const SECRET_NAME = new RegExp(SECRET_WORD, "i")

/** Patterns applied in order. Each replaces only the secret part where it can. */
const PATTERNS: Array<[RegExp, string | ((...m: string[]) => string)]> = [
  // PEM private key blocks.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // Authorization headers / bearer tokens.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_m, scheme) => `${scheme} ${REDACTED}`],
  // Credentials embedded in URLs: scheme://user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]+):([^\s@/]+)@/gi, (_m, s, u) => `${s}${u}:${REDACTED}@`],
  // Well-known token formats.
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // CLI flags carrying a secret: --token X, --password=X, --api-key "X"
  [
    /(--?(?:[a-z-]*(?:token|secret|password|passwd|api-?key|access-?key|auth)[a-z-]*))(\s+|=)("[^"]*"|'[^']*'|\S+)/gi,
    (_m, flag, sep) => `${flag}${sep}${REDACTED}`,
  ],
  // NAME=value / export NAME=value / "NAME": "value" / NAME: value where NAME looks secret.
  [
    // The secret word is matched INSIDE the name so a non-secret label (e.g.
    // "Run: GITHUB_TOKEN=…") can't swallow the assignment that follows it.
    new RegExp(
      `\\b([A-Za-z0-9_]*${SECRET_WORD}[A-Za-z0-9_]*)(\\s*[=:]\\s*|"\\s*:\\s*)("[^"\\n]*"|'[^'\\n]*'|[^\\s"',;]+)`,
      "gi",
    ),
    (m, name, sep, value) => (isRedacted(value) ? m : `${name}${sep}${REDACTED}`),
  ],
]

function isRedacted(value: string): boolean {
  // Also skip an auth scheme word: "Authorization: Bearer [REDACTED]" was
  // already handled by the header rule and should keep its scheme visible.
  const bare = value.replace(/["']/g, "")
  return bare === REDACTED || /^(?:Bearer|Basic|Token)$/i.test(bare)
}

/**
 * Literal values of this host's own secret-looking env vars. If the agent echoes
 * one into a command or file, it's scrubbed even when no pattern matches.
 * Short values are skipped so we don't mangle ordinary text.
 */
export function secretEnvValues(env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = []
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 8 && SECRET_NAME.test(name)) out.push(value)
  }
  // Longest first so a value containing another is replaced whole.
  return out.sort((a, b) => b.length - a.length)
}

export type Redactor = {
  text(input: string): string
  value(input: unknown): unknown
}

/** Build a redactor bound to a set of literal secret values (default: host env). */
export function createRedactor(literals: string[] = secretEnvValues()): Redactor {
  const text = (input: string): string => {
    let out = input
    for (const literal of literals) out = out.split(literal).join(REDACTED)
    for (const [re, replacement] of PATTERNS) {
      out = out.replace(re, replacement as (substring: string, ...args: string[]) => string)
    }
    return out
  }
  const value = (input: unknown, depth = 0): unknown => {
    if (typeof input === "string") return text(input)
    // why: cap recursion on pathological inputs; anything deeper is dropped.
    if (depth > 8) return REDACTED
    if (Array.isArray(input)) return input.map((v) => value(v, depth + 1))
    if (input && typeof input === "object") {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(input)) {
        out[k] = SECRET_NAME.test(k) && typeof v === "string" ? REDACTED : value(v, depth + 1)
      }
      return out
    }
    return input
  }
  return { text, value: (input) => value(input) }
}
