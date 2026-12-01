import { z } from "zod"
import type { ControlPlane } from "./lifecycle.js"
import { type HostCredential, HostCredentialSchema } from "./types.js"

/**
 * The `ControlPlane` over the roamux web API, used by `roamux cloud`. The host
 * credential is minted by the existing device flow: the user approves a code
 * in their own browser, which ties the new host to exactly their account. No
 * new user-auth surface. Everything after that is authenticated by the host
 * credential itself (`/api/host/provisioned`). Response bodies are parsed with
 * Zod and never echoed into errors (they may carry the secret).
 */
const Envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ ok: z.boolean(), data: data.optional(), error: z.string().optional() })

const StartData = z.object({
  deviceCode: z.string(),
  userCode: z.string(),
  verificationUriComplete: z.string(),
  pollIntervalMs: z.number(),
  expiresInMs: z.number(),
})
const PollData = z.object({
  status: z.string(),
  hostId: z.string().optional(),
  hostSecret: z.string().optional(),
  userId: z.string().optional(),
})
const StatusData = z.object({ status: z.string() })

export type HttpControlPlaneOptions = {
  apiUrl: string
  /** Show the device code to the user (they approve it in their browser). */
  onUserCode?: (userCode: string, url: string) => void
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

export class HttpControlPlane implements ControlPlane {
  private readonly api: string
  private readonly fetch: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>

  constructor(private readonly opts: HttpControlPlaneOptions) {
    this.api = opts.apiUrl.replace(/\/$/, "")
    this.fetch = opts.fetch ?? fetch
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  private async call<T extends z.ZodTypeAny>(
    method: string,
    path: string,
    body: unknown,
    data: T,
  ): Promise<z.infer<T>> {
    const res = await this.fetch(`${this.api}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    const parsed = Envelope(data).safeParse(await res.json().catch(() => null))
    if (!res.ok || !parsed.success || !parsed.data.ok || parsed.data.data === undefined) {
      throw new Error(`${method} ${path} failed (HTTP ${res.status})`)
    }
    return parsed.data.data
  }

  async issueCredential(name: string): Promise<HostCredential> {
    const start = await this.call(
      "POST",
      "/api/device/start",
      { hostName: name, platform: "cloud" },
      StartData,
    )
    this.opts.onUserCode?.(start.userCode, start.verificationUriComplete)
    const deadline = Date.now() + start.expiresInMs
    while (Date.now() < deadline) {
      await this.sleep(start.pollIntervalMs)
      const poll = await this.call(
        "POST",
        "/api/device/poll",
        { deviceCode: start.deviceCode },
        PollData,
      )
      if (poll.status === "approved") {
        return HostCredentialSchema.parse({
          hostId: poll.hostId,
          hostSecret: poll.hostSecret,
          userId: poll.userId,
        })
      }
      if (poll.status !== "pending") throw new Error(`device code ${poll.status}`)
    }
    throw new Error("device code expired before it was approved")
  }

  async recordProvisioned(
    cred: HostCredential,
    meta: { provider: string; ref: string; trustTier: string },
  ): Promise<void> {
    await this.call(
      "POST",
      "/api/host/provisioned",
      { op: "record", hostId: cred.hostId, hostSecret: cred.hostSecret, ...meta },
      StatusData,
    )
  }

  async isOnline(cred: HostCredential): Promise<boolean> {
    const res = await this.call(
      "POST",
      "/api/host/provisioned",
      { op: "status", hostId: cred.hostId, hostSecret: cred.hostSecret },
      StatusData,
    )
    return res.status === "online"
  }

  async revoke(cred: HostCredential): Promise<void> {
    await this.call(
      "DELETE",
      "/api/host/provisioned",
      { hostId: cred.hostId, hostSecret: cred.hostSecret },
      z.object({ revoked: z.boolean() }),
    )
  }
}
