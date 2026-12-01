/**
 * Scrub secret values from anything we log. Every provisioner and CLI log
 * line goes through a Redactor that knows the secrets in play (the host
 * secret, provider API keys), so a stray `${error.message}` that echoes a
 * request body can't leak them. Defense in depth: we also never build log
 * lines from secrets on purpose.
 */
export class Redactor {
  private readonly secrets = new Set<string>()

  /** Register a secret value. Ignores short values that would over-match. */
  add(secret: string | undefined): this {
    if (secret && secret.length >= 8) this.secrets.add(secret)
    return this
  }

  scrub(text: string): string {
    let out = text
    for (const s of this.secrets) out = out.split(s).join("[redacted]")
    return out
  }

  /** Wrap a logger so every line is scrubbed first. */
  wrap(log: (msg: string) => void): (msg: string) => void {
    return (msg) => log(this.scrub(msg))
  }
}
