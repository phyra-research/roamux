import { z } from "zod"
import { bootstrapScript } from "./bootstrap.js"
import { egressAllowlist } from "./egress.js"
import { headlessAuthFor } from "./headless-auth.js"
import { ProviderHttp, ignoreNotFound } from "./http.js"
import type {
  HostCredential,
  HostProvisioner,
  ProvisionSpec,
  ProvisionState,
  ProvisionedHost,
} from "./types.js"

/**
 * Prime Intellect Sandboxes (https://docs.primeintellect.ai/sandboxes), from
 * the public API docs/OpenAPI as of 2026-12-01. DISABLED unless PRIME_API_KEY
 * is set. Never exercised against the real API in tests (fake HTTP only).
 *
 * How the trust-tier rules map onto Prime:
 *   - model key: never sent. The user stores it with `prime secret create
 *     <NAME>`; a `network_rules` entry injects it into the model API's auth
 *     header at the egress proxy (`${prime.secrets.<NAME>}`), so the sandbox
 *     only sees a dummy.
 *   - host credential: `secrets` (encrypted, never returned by the API), not
 *     `environment_vars` (visible on inspect).
 *   - egress: `network_allowlist` (bootstrap phase), then `PUT /egress-policy`
 *     with the run-phase allowlist once the daemon is online.
 *   - billing: `timeout_minutes` = lifetime cap; teardown = DELETE.
 *   - ownership: labels `roamux`, `roamux-user:<id>`, `roamux-host:<id>`.
 */
export const PRIME_DEFAULT_BASE_URL = "https://api.primeintellect.ai/api/v1/sandbox"
/** Prime's egress-proxy CA, trusted so header injection works over TLS. */
export const PRIME_CA_PATH = "/mnt/sandboxd/platform-ca.pem"

export type PrimeIntellectOptions = {
  apiKey?: string
  baseUrl?: string
  teamId?: string
  /** Base image. Bootstrap needs git, curl, node/npm. */
  image?: string
  daemonUrl?: string
  fetch?: typeof fetch
}

const Sandbox = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    status: z.string(),
    labels: z.array(z.string()).nullish(),
    createdAt: z.string().nullish(),
  })
  .passthrough()
type Sandbox = z.infer<typeof Sandbox>

const SandboxList = z.object({
  sandboxes: z.array(Sandbox),
  has_next: z.boolean().optional(),
})

const STATE: Record<string, ProvisionState> = {
  PENDING: "provisioning",
  PROVISIONING: "provisioning",
  RUNNING: "running",
  PAUSED: "paused",
  ERROR: "failed",
  TERMINATED: "terminated",
  TIMEOUT: "terminated",
}

const label = {
  user: (id: string) => `roamux-user:${id}`,
  host: (id: string) => `roamux-host:${id}`,
}

export class PrimeIntellectProvisioner implements HostProvisioner {
  readonly id = "prime-intellect" as const
  readonly displayName = "Prime Intellect"
  readonly trustTier = "third-party-sandbox" as const
  private readonly apiKey: string | undefined
  private readonly http: ProviderHttp

  constructor(private readonly opts: PrimeIntellectOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.PRIME_API_KEY
    this.http = new ProviderHttp({
      provider: this.displayName,
      baseUrl: opts.baseUrl ?? PRIME_DEFAULT_BASE_URL,
      headers: { authorization: `Bearer ${this.apiKey ?? ""}` },
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    })
  }

  isConfigured(): boolean {
    return !!this.apiKey
  }

  /** The create body. Exposed for tests: it must hold no model key value. */
  createRequest(spec: ProvisionSpec, cred: HostCredential): Record<string, unknown> {
    const auth = headlessAuthFor(spec.harness)
    const modelHost = spec.modelApiHost ?? auth?.modelHost
    const script = bootstrapScript(spec, {
      caCertPath: PRIME_CA_PATH,
      daemonUrl: this.opts.daemonUrl,
    })
    return {
      name: `roamux-${spec.hostId}`.slice(0, 100),
      docker_image: this.opts.image ?? "node:22-bookworm",
      start_command: { executable: "/bin/sh", args: ["-c", script] },
      cpu_cores: spec.resources.cpu,
      memory_gb: spec.resources.memoryGb,
      disk_size_gb: spec.resources.diskGb,
      timeout_minutes: spec.maxLifetimeMinutes,
      environment_vars: { ROAMUX_HOST_ID: cred.hostId, ROAMUX_USER_ID: cred.userId },
      secrets: { ROAMUX_HOST_SECRET: cred.hostSecret },
      labels: ["roamux", label.user(cred.userId), label.host(cred.hostId)],
      network_allowlist: egressAllowlist({
        apiUrl: spec.apiUrl,
        repoUrl: spec.repo.url,
        harness: spec.harness,
        modelApiHost: spec.modelApiHost,
        phase: "bootstrap",
      }),
      ...(auth && modelHost && spec.modelKeySecretName
        ? {
            network_rules: {
              [modelHost]: {
                headers: {
                  [auth.header.name]: auth.header.format(
                    `\${prime.secrets.${spec.modelKeySecretName}}`,
                  ),
                },
              },
            },
          }
        : {}),
      idempotency_key: spec.hostId,
      ...(this.opts.teamId ? { team_id: this.opts.teamId } : {}),
    }
  }

  async create(spec: ProvisionSpec, cred: HostCredential): Promise<ProvisionedHost> {
    const res = Sandbox.parse(await this.http.json("POST", "", this.createRequest(spec, cred)))
    return this.toHost(res)
  }

  async status(ref: string): Promise<ProvisionedHost | null> {
    try {
      return this.toHost(Sandbox.parse(await this.http.json("GET", `/${enc(ref)}`)))
    } catch (err) {
      if ((err as { notFound?: boolean }).notFound) return null
      throw err
    }
  }

  async pause(ref: string): Promise<void> {
    await this.http.request("POST", `/${enc(ref)}/pause`)
  }

  async resume(ref: string): Promise<void> {
    await this.http.request("POST", `/${enc(ref)}/resume`)
  }

  async teardown(ref: string): Promise<void> {
    await ignoreNotFound(() => this.http.request("DELETE", `/${enc(ref)}`))
  }

  async list(filter: { userId: string }): Promise<ProvisionedHost[]> {
    const out: ProvisionedHost[] = []
    for (let page = 1; page <= 50; page++) {
      const q = new URLSearchParams({ page: String(page), per_page: "100" })
      q.append("labels", "roamux")
      q.append("labels", label.user(filter.userId))
      if (this.opts.teamId) q.set("team_id", this.opts.teamId)
      const res = SandboxList.parse(await this.http.json("GET", `?${q}`))
      for (const s of res.sandboxes) {
        const h = this.toHost(s)
        // Double-check the label server-side filtering promised.
        if (h.userId === filter.userId) out.push(h)
      }
      if (!res.has_next) break
    }
    return out
  }

  async lockEgress(ref: string, allowlist: string[]): Promise<void> {
    // PUT replaces the whole policy, so keep the key-injection rules.
    const current = z
      .object({ policy: z.object({ rules: z.unknown().optional() }).passthrough().nullish() })
      .passthrough()
      .parse(await this.http.json("GET", `/${enc(ref)}/egress-policy`))
    await this.http.request("PUT", `/${enc(ref)}/egress-policy`, {
      allowlist,
      denylist: null,
      rules: current.policy?.rules ?? null,
    })
  }

  private toHost(s: Sandbox): ProvisionedHost {
    const labels = s.labels ?? []
    const find = (prefix: string) =>
      labels.find((l) => l.startsWith(prefix))?.slice(prefix.length) ?? ""
    return {
      provider: "prime-intellect",
      ref: s.id,
      hostId: find("roamux-host:"),
      userId: find("roamux-user:"),
      name: s.name ?? s.id,
      state: STATE[s.status.toUpperCase()] ?? "provisioning",
      ...(s.createdAt ? { createdAt: s.createdAt } : {}),
    }
  }
}

const enc = encodeURIComponent
