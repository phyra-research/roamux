import { randomUUID } from "node:crypto"

/**
 * An in-memory stand-in for the roamux web API, served over real HTTP, for
 * provisioner contract tests. It implements exactly the routes a provisioned
 * host touches: the device flow, /api/host/heartbeat, /api/host/provisioned
 * and /api/host/ably-token, with the same {ok,data} envelope and the same
 * per-user scoping as the real routes. `approveAs` decides which user the
 * next device code is approved for, standing in for "the user clicked
 * Approve in their browser".
 */
export type FakeHost = {
  hostId: string
  userId: string
  name: string
  secret: string
  status: "online" | "offline" | "degraded"
  revoked: boolean
  provisioned?: { provider: string; ref: string; trustTier: string }
}

export class FakeControlPlane {
  approveAs = "user-a"
  readonly hosts = new Map<string, FakeHost>()
  private readonly pending = new Map<string, { name: string; userId: string; taken: boolean }>()
  private readonly server: ReturnType<typeof Bun.serve>

  constructor() {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.handle(req) })
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`
  }

  stop(): void {
    this.server.stop(true)
  }

  /** What `list_hosts` returns for a user: their hosts only. */
  listHosts(userId: string): Omit<FakeHost, "secret">[] {
    return [...this.hosts.values()]
      .filter((h) => h.userId === userId)
      .map(({ secret: _secret, ...rest }) => rest)
  }

  /** Host ids still live (not revoked) for a user: the "known" set for leak detection. */
  liveHostIds(userId: string): string[] {
    return this.listHosts(userId)
      .filter((h) => !h.revoked)
      .map((h) => h.hostId)
  }

  private auth(body: { hostId?: unknown; hostSecret?: unknown }): FakeHost | null {
    const h = typeof body.hostId === "string" ? this.hosts.get(body.hostId) : undefined
    return h && !h.revoked && h.secret === body.hostSecret ? h : null
  }

  private async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const ok = (data: unknown) => Response.json({ ok: true, data })
    const deny = () =>
      Response.json({ ok: false, error: "invalid host credential" }, { status: 401 })

    switch (`${req.method} ${path}`) {
      case "POST /api/device/start": {
        const deviceCode = randomUUID()
        this.pending.set(deviceCode, {
          name: String(body.hostName),
          userId: this.approveAs,
          taken: false,
        })
        return ok({
          deviceCode,
          userCode: "TEST-CODE",
          verificationUriComplete: `${this.url}/link?code=TEST-CODE`,
          pollIntervalMs: 5,
          expiresInMs: 5000,
        })
      }
      case "POST /api/device/poll": {
        const p = this.pending.get(String(body.deviceCode))
        if (!p || p.taken) return ok({ status: "unknown" })
        p.taken = true
        const host: FakeHost = {
          hostId: randomUUID(),
          userId: p.userId,
          name: p.name,
          secret: `fake-host-secret-${randomUUID()}`,
          status: "offline",
          revoked: false,
        }
        this.hosts.set(host.hostId, host)
        return ok({
          status: "approved",
          hostId: host.hostId,
          hostSecret: host.secret,
          userId: host.userId,
        })
      }
      case "POST /api/host/heartbeat": {
        const h = this.auth(body)
        if (!h) return deny()
        h.status = (body.status as FakeHost["status"]) ?? "online"
        return ok({ status: h.status })
      }
      case "POST /api/host/provisioned": {
        const h = this.auth(body)
        if (!h) return deny()
        if (body.op === "record") {
          h.provisioned = {
            provider: String(body.provider),
            ref: String(body.ref),
            trustTier: String(body.trustTier),
          }
        }
        return ok({ status: h.status })
      }
      case "DELETE /api/host/provisioned": {
        const h = this.auth(body)
        if (h) {
          h.revoked = true
          h.status = "offline"
        }
        return ok({ revoked: true })
      }
      case "POST /api/host/ably-token": {
        const h = this.auth(body)
        if (!h) return deny()
        return Response.json({
          clientId: `host:${h.hostId}`,
          capability: JSON.stringify({
            [`openremote:user:${h.userId}:host:${h.hostId}:*`]: [
              "subscribe",
              "publish",
              "presence",
            ],
          }),
        })
      }
      default:
        return new Response("not found", { status: 404 })
    }
  }
}
