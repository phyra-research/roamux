import { z } from "zod"
import { bootstrapScript } from "./bootstrap.js"
import { egressAllowlist } from "./egress.js"
import { headlessAuthFor } from "./headless-auth.js"
import { ProviderHttp, ignoreNotFound } from "./http.js"
import {
  type HostCredential,
  type HostProvisioner,
  ProvisionError,
  type ProvisionSpec,
  type ProvisionState,
  type ProvisionedHost,
} from "./types.js"

/**
 * Sail Research Sailboxes (https://docs.sailresearch.com/sailboxes), from the
 * public API docs/OpenAPI (spec 2026-10-04) as of 2026-12-01. DISABLED unless
 * SAIL_API_KEY (org-scoped) and SAIL_APP_ID are set. Never exercised against
 * the real API in tests (fake HTTP only).
 *
 * How the trust-tier rules map onto Sail:
 *   - model key: never sent. The user stores it as an org secret
 *     (`PUT /secrets/{name}` or the dashboard). A SAVED egress policy injects
 *     it into the model API's auth header. Sail does not allow secrets in
 *     inline policies, so we save one per host.
 *   - host credential: Sail's create `env` is documented as NOT secret, so the
 *     credential is passed only in the env of the bootstrap `exec` request.
 *   - egress: the saved policy's allowlist (bootstrap phase), then a new
 *     run-phase policy swapped in with `PUT /sailboxes/{id}/egress-policy`.
 *   - billing: `max_lifetime_seconds` = lifetime cap; teardown = terminate.
 *   - ownership: Sail has no labels, so the name encodes owner and host:
 *     `roamux-u-<userId>-h-<hostId>`, plus `external_id` = hostId.
 *
 * UNVERIFIED (confirm in the first real run, see docs/cloud-hosts.md):
 * - the saved-policy create path (`POST /egress-policies`) and the shape of
 *   its secret-placeholder `env`/`rules` document;
 * - `GET /sailboxes/{id}` for retrieve;
 * - whether exec-request env is kept out of the sailbox's listed env.
 */
export const SAIL_DEFAULT_BASE_URL = "https://sailbox-api.sailresearch.com/v1"

export type SailOptions = {
  apiKey?: string
  appId?: string
  baseUrl?: string
  /** OCI image ref. Bootstrap needs git, curl, node/npm. */
  image?: string
  daemonUrl?: string
  fetch?: typeof fetch
}

const Sailbox = z
  .object({
    sailbox_id: z.string(),
    name: z.string().optional(),
    state: z.string().optional(),
    status: z.string().optional(),
    created_at: z.string().nullish(),
  })
  .passthrough()
type Sailbox = z.infer<typeof Sailbox>

const SailboxList = z.object({ data: z.array(Sailbox), has_more: z.boolean().optional() })
const Policy = z.object({ id: z.string() }).passthrough()

const STATE: Record<string, ProvisionState> = {
  creating: "provisioning",
  resuming: "provisioning",
  running: "running",
  pausing: "paused",
  paused: "paused",
  sleeping: "paused",
  terminating: "terminated",
  terminated: "terminated",
  failed: "failed",
}

const NAME = /^roamux-u-(.+)-h-([0-9a-f-]{36})$/

export class SailProvisioner implements HostProvisioner {
  readonly id = "sail" as const
  readonly displayName = "Sail"
  readonly trustTier = "third-party-sandbox" as const
  private readonly apiKey: string | undefined
  private readonly appId: string | undefined
  private readonly http: ProviderHttp
  /** Per-host model-key injection rules, re-used when egress is locked down. */
  private readonly injection = new Map<string, { rules: unknown; env: unknown }>()

  constructor(private readonly opts: SailOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.SAIL_API_KEY
    this.appId = opts.appId ?? process.env.SAIL_APP_ID
    this.http = new ProviderHttp({
      provider: this.displayName,
      baseUrl: opts.baseUrl ?? SAIL_DEFAULT_BASE_URL,
      headers: { authorization: `Bearer ${this.apiKey ?? ""}` },
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    })
  }

  isConfigured(): boolean {
    return !!this.apiKey && !!this.appId
  }

  /** Model-key injection: a placeholder that Sail resolves from the org secret. */
  private injectionFor(spec: ProvisionSpec): { rules: unknown; env: unknown } {
    const auth = headlessAuthFor(spec.harness)
    const host = spec.modelApiHost ?? auth?.modelHost
    if (!auth || !host || !spec.modelKeySecretName) return { rules: undefined, env: undefined }
    return {
      env: { ROAMUX_MODEL_KEY: { secret: spec.modelKeySecretName } },
      rules: {
        [host]: [
          {
            request: { headers: { [auth.header.name]: auth.header.format("${ROAMUX_MODEL_KEY}") } },
          },
        ],
      },
    }
  }

  private async savePolicy(
    name: string,
    allowlist: string[],
    inj: { rules: unknown; env: unknown },
  ) {
    const doc = {
      allowlist,
      ...(inj.rules ? { rules: inj.rules } : {}),
      ...(inj.env ? { env: inj.env } : {}),
    }
    return Policy.parse(await this.http.json("POST", "/egress-policies", { name, policy: doc })).id
  }

  async create(spec: ProvisionSpec, cred: HostCredential): Promise<ProvisionedHost> {
    const inj = this.injectionFor(spec)
    const policyId = await this.savePolicy(
      `roamux-${spec.hostId}-bootstrap`,
      egressAllowlist({
        apiUrl: spec.apiUrl,
        repoUrl: spec.repo.url,
        harness: spec.harness,
        modelApiHost: spec.modelApiHost,
        phase: "bootstrap",
      }),
      inj,
    )
    const box = Sailbox.parse(
      await this.http.json(
        "POST",
        "/sailboxes",
        {
          name: `roamux-u-${cred.userId}-h-${cred.hostId}`,
          app_id: this.appId,
          external_id: cred.hostId,
          image: { oci: { ref: this.opts.image ?? "docker.io/library/node:22-bookworm" } },
          vcpu_count: spec.resources.cpu,
          // Sail's minimums: 16 GiB memory, 8 GiB disk.
          memory_limit_gib: Math.max(16, Math.ceil(spec.resources.memoryGb)),
          state_disk_limit_gib: Math.max(8, Math.ceil(spec.resources.diskGb)),
          max_lifetime_seconds: spec.maxLifetimeMinutes * 60,
          egress_policy: policyId,
          env: { ROAMUX_HOST_ID: cred.hostId, ROAMUX_USER_ID: cred.userId },
        },
        { "Idempotency-Key": `roamux-create-${cred.hostId}` },
      ),
    )
    this.injection.set(box.sailbox_id, inj)

    // Start bootstrap in the background. The host secret travels only in this
    // exec request's env, not in the sailbox's stored (visible) env.
    const res = await this.http.request(
      "POST",
      `/sailboxes/${enc(box.sailbox_id)}/exec`,
      {
        command: ["/bin/sh", "-c", bootstrapScript(spec, { daemonUrl: this.opts.daemonUrl })],
        background: true,
        env: { ROAMUX_HOST_SECRET: cred.hostSecret },
      },
      { "Idempotency-Key": `roamux-bootstrap-${cred.hostId}` },
    )
    const event = await firstNdjsonEvent(res)
    if (event.type === "exit" && event.return_code !== 0) {
      throw new ProvisionError("daemon", `bootstrap exited with code ${event.return_code}`)
    }
    return this.toHost(box)
  }

  async status(ref: string): Promise<ProvisionedHost | null> {
    try {
      return this.toHost(Sailbox.parse(await this.http.json("GET", `/sailboxes/${enc(ref)}`)))
    } catch (err) {
      if ((err as { notFound?: boolean }).notFound) return null
      throw err
    }
  }

  async pause(ref: string): Promise<void> {
    await this.http.request("POST", `/sailboxes/${enc(ref)}/pause`)
  }

  async resume(ref: string): Promise<void> {
    const res = z
      .object({ resume_state: z.string().optional() })
      .passthrough()
      .parse(await this.http.json("POST", `/sailboxes/${enc(ref)}/resume`))
    // Sail answers 200 even when resume fails; the outcome is in the body.
    if (res.resume_state === "terminal_unavailable") {
      throw new ProvisionError("daemon", "sailbox can no longer be resumed")
    }
  }

  async teardown(ref: string): Promise<void> {
    // Terminating an already-terminated sailbox succeeds; 404 means gone.
    await ignoreNotFound(() => this.http.request("POST", `/sailboxes/${enc(ref)}/terminate`))
    this.injection.delete(ref)
  }

  async list(filter: { userId: string }): Promise<ProvisionedHost[]> {
    const out: ProvisionedHost[] = []
    for (let offset = 0; offset < 5000; offset += 100) {
      const q = new URLSearchParams({
        search: `roamux-u-${filter.userId}-h-`,
        exclude_status: "terminated",
        limit: "100",
        offset: String(offset),
      })
      if (this.appId) q.set("app", this.appId)
      const res = SailboxList.parse(await this.http.json("GET", `/sailboxes?${q}`))
      for (const b of res.data) {
        const h = this.toHost(b)
        if (h.userId === filter.userId) out.push(h)
      }
      if (!res.has_more) break
    }
    return out
  }

  async lockEgress(ref: string, allowlist: string[]): Promise<void> {
    const inj = this.injection.get(ref) ?? { rules: undefined, env: undefined }
    const policyId = await this.savePolicy(`roamux-${ref}-run`, allowlist, inj)
    await this.http.request("PUT", `/sailboxes/${enc(ref)}/egress-policy`, {
      egress_policy: policyId,
    })
  }

  private toHost(b: Sailbox): ProvisionedHost {
    const m = NAME.exec(b.name ?? "")
    const raw = (b.state ?? b.status ?? "creating").toLowerCase()
    return {
      provider: "sail",
      ref: b.sailbox_id,
      userId: m?.[1] ?? "",
      hostId: m?.[2] ?? "",
      name: b.name ?? b.sailbox_id,
      state: STATE[raw] ?? "provisioning",
      ...(b.created_at ? { createdAt: b.created_at } : {}),
    }
  }
}

const enc = encodeURIComponent

/** Read just the first NDJSON event, then let go of the stream. */
async function firstNdjsonEvent(res: Response): Promise<{ type?: string; return_code?: number }> {
  if (!res.body) return {}
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  try {
    while (!buf.includes("\n")) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const line = buf.split("\n").find((l) => l.trim())
  return line ? (JSON.parse(line) as { type?: string; return_code?: number }) : {}
}
