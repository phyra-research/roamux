import { describe, expect, test } from "bun:test"
import { REDACTED, createRedactor, secretEnvValues } from "./redact.js"

const r = createRedactor([])

describe("redact", () => {
  test("leaves ordinary commands and diffs alone", () => {
    const cmd = "bun test --filter auth && git diff HEAD~1"
    expect(r.text(cmd)).toBe(cmd)
    const diff = "@@ -1 +1 @@\n-const port = 3000\n+const port = 8080\n"
    expect(r.text(diff)).toBe(diff)
  })

  test("secret-named env assignments", () => {
    expect(r.text("GITHUB_TOKEN=abc123def456 gh pr list")).toBe(
      `GITHUB_TOKEN=${REDACTED} gh pr list`,
    )
    expect(r.text("export OPENAI_API_KEY='zzzzzzzz'")).toBe(`export OPENAI_API_KEY=${REDACTED}`)
    expect(r.text('+DB_PASSWORD="hunter22"')).toBe(`+DB_PASSWORD=${REDACTED}`)
    expect(r.text("PORT=3000")).toBe("PORT=3000")
    // A non-secret label before the assignment must not hide it.
    expect(r.text("Run: GITHUB_TOKEN=abc12345 gh")).toBe(`Run: GITHUB_TOKEN=${REDACTED} gh`)
  })

  test("JSON-ish secret keys", () => {
    expect(r.text('{"apiKey": "abcdefgh123"}')).toBe(`{"apiKey": ${REDACTED}}`)
  })

  test("bearer / basic auth headers", () => {
    expect(r.text('curl -H "Authorization: Bearer abcdefghijklmnop" x')).toContain(
      `Bearer ${REDACTED}`,
    )
    expect(r.text('curl -H "Authorization: Bearer abcdefghijklmnop" x')).not.toContain("abcdefgh")
  })

  test("well-known token formats", () => {
    const samples = [
      "sk-ant-api03-AAAAAAAAAAAAAAAA",
      "sk-proj-AAAAAAAAAAAAAAAAAAAAAAAA",
      `ghp_${"a".repeat(36)}`,
      `github_pat_${"a".repeat(40)}`,
      "xoxb-1234567890-abcdef",
      "AKIAABCDEFGHIJKLMNOP",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    ]
    for (const s of samples) {
      expect(r.text(`echo ${s} done`)).toBe(`echo ${REDACTED} done`)
    }
  })

  test("secret CLI flags", () => {
    expect(r.text("tool --token abcdef123 --verbose")).toBe(`tool --token ${REDACTED} --verbose`)
    expect(r.text("mysql --password=hunter22 db")).toBe(`mysql --password=${REDACTED} db`)
  })

  test("URL credentials", () => {
    expect(r.text("git clone https://me:s3cretpass@github.com/x/y")).toBe(
      `git clone https://me:${REDACTED}@github.com/x/y`,
    )
  })

  test("PEM private keys", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----"
    expect(r.text(`+${pem}\n`)).toBe(`+${REDACTED}\n`)
  })

  test("literal host env secret values", () => {
    const env = { MY_SERVICE_TOKEN: "opaque-value-123", HOME: "/Users/me", SHORT_TOKEN: "x" }
    const lits = secretEnvValues(env)
    expect(lits).toEqual(["opaque-value-123"])
    const rr = createRedactor(lits)
    expect(rr.text("curl x?k=opaque-value-123")).toBe(`curl x?k=${REDACTED}`)
    expect(rr.text("ls /Users/me")).toBe("ls /Users/me")
  })

  test("deep value redaction (legacy `input` payloads)", () => {
    const out = r.value({
      command: "STRIPE_SECRET=sk_live_abcdef echo",
      env: { AWS_SECRET_ACCESS_KEY: "anything", PATH: "/bin" },
      args: ["--token", "abc", `ghp_${"b".repeat(36)}`],
      n: 3,
    }) as Record<string, unknown>
    expect(out.command).toBe(`STRIPE_SECRET=${REDACTED} echo`)
    expect(out.env).toEqual({ AWS_SECRET_ACCESS_KEY: REDACTED, PATH: "/bin" })
    expect((out.args as string[])[2]).toBe(REDACTED)
    expect(out.n).toBe(3)
  })
})
