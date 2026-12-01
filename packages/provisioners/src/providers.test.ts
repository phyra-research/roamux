import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { provisionHost, teardownWithRetry } from "./lifecycle.js"
import { PrimeIntellectProvisioner } from "./prime-intellect.js"
import { SailProvisioner } from "./sail.js"
import {
  type HostCredential,
  ProvisionError,
  ProvisionSpecSchema,
  ProvisionerError,
} from "./types.js"

/**
 * Provider clients against FAKE HTTP servers (Bun.serve). No real cloud, no
 * real keys: these pin the request shapes we built from the public docs and
 * the trust-tier rules (model key never sent, host secret only in a secret
 * field, idempotent teardown, retries).
 */

const MODEL_KEY = "sk-ant-api03-REAL-LOOKING-KEY-never-sent"
const cred: HostCredential = {
  hostId: "0b9a1a52-5f0e-4a6c-9d5b-6a3a2b9f1c11",
  hostSecret: "host-secret-0123456789abcdef",
  userId: "user-a",
}
const spec = ProvisionSpecSchema.parse({
  userId: cred.userId,
  hostId: cred.hostId,
  name: "cloud-1",
  apiUrl: "https://remote.example.com",
  repo: { url: "https://github.com/acme/app.git" },
  harness: "claude-code",
  modelKeySecretName: "ANTHROPIC_API_KEY",
})

type Seen = { method: string; path: string; auth: string | null; body: unknown; raw: string }
let seen: Seen[] = []
let handler: (req: Request, path: string) => Response | Promise<Response> = () =>
  new Response("no handler", { status: 500 })
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url)
    const raw = await req.text()
    const path = url.pathname + url.search
    seen.push({
      method: req.method,
      path,
      auth: req.headers.get("authorization"),
      body: raw ? JSON.parse(raw) : undefined,
      raw,
    })
    return handler(req, path)
  },
})
const base = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))
beforeEach(() => {
  seen = []
})
const sleep = async () => {}
const allTraffic = () => seen.map((s) => s.raw + s.path).join("\n")

describe("PrimeIntellectProvisioner", () => {
  const prime = new PrimeIntellectProvisioner({ apiKey: "pk-test", baseUrl: base })
  const sandbox = (status: string, extra: object = {}) => ({
    id: "sbx_1",
    name: `roamux-${cred.hostId}`,
    status,
    labels: ["roamux", `roamux-user:${cred.userId}`, `roamux-host:${cred.hostId}`],
    ...extra,
  })

  test("disabled unless configured", () => {
    const saved = process.env.PRIME_API_KEY
    Reflect.deleteProperty(process.env, "PRIME_API_KEY")
    expect(new PrimeIntellectProvisioner({ baseUrl: base }).isConfigured()).toBe(false)
    if (saved !== undefined) process.env.PRIME_API_KEY = saved
    expect(prime.isConfigured()).toBe(true)
  })

  test("create: bearer auth, secrets vs env, key injection by NAME, labels, lifetime cap", async () => {
    handler = () => Response.json(sandbox("PENDING"), { status: 201 })
    const host = await prime.create(spec, cred)
    expect(host).toMatchObject({ ref: "sbx_1", hostId: cred.hostId, userId: "user-a" })
    expect(host.state).toBe("provisioning")

    const req = seen[0]!
    expect(req.method).toBe("POST")
    expect(req.auth).toBe("Bearer pk-test")
    const body = req.body as Record<string, unknown>
    expect(body.secrets).toEqual({ ROAMUX_HOST_SECRET: cred.hostSecret })
    expect(JSON.stringify(body.environment_vars)).not.toContain(cred.hostSecret)
    expect(JSON.stringify(body.start_command)).not.toContain(cred.hostSecret)
    expect(body.network_rules).toEqual({
      "api.anthropic.com": { headers: { "x-api-key": "${prime.secrets.ANTHROPIC_API_KEY}" } },
    })
    expect(body.labels).toContain("roamux-user:user-a")
    expect(body.timeout_minutes).toBe(24 * 60)
    expect(body.network_allowlist).toContain("registry.npmjs.org")
    expect(body.idempotency_key).toBe(cred.hostId)
    expect(allTraffic()).not.toContain(MODEL_KEY)
  })

  test("status maps states; 404 → null", async () => {
    handler = (_r, p) =>
      p.endsWith("/gone") ? new Response("", { status: 404 }) : Response.json(sandbox("RUNNING"))
    expect((await prime.status("sbx_1"))?.state).toBe("running")
    expect(await prime.status("gone")).toBeNull()
  })

  test("list filters by the user's label", async () => {
    handler = () => Response.json({ sandboxes: [sandbox("RUNNING")], has_next: false })
    const hosts = await prime.list({ userId: "user-a" })
    expect(hosts.map((h) => h.ref)).toEqual(["sbx_1"])
    expect(seen[0]!.path).toContain("labels=roamux-user%3Auser-a")
  })

  test("teardown is idempotent (404 ok) and retried on 5xx until verified gone", async () => {
    handler = () => new Response("", { status: 404 })
    await prime.teardown("sbx_1")

    let deletes = 0
    handler = (req) => {
      if (req.method === "DELETE")
        return ++deletes < 3 ? new Response("", { status: 503 }) : Response.json({ success: true })
      return Response.json(sandbox("TERMINATED"))
    }
    await teardownWithRetry(prime, "sbx_1", { sleep })
    expect(deletes).toBe(3)
  })

  test("non-retryable error is not retried, and carries no body", async () => {
    handler = () => new Response(`denied ${cred.hostSecret}`, { status: 403 })
    const err = await prime.teardown("sbx_1").catch((e) => e)
    expect(err).toBeInstanceOf(ProvisionerError)
    expect(err.retryable).toBe(false)
    expect(err.message).not.toContain(cred.hostSecret)
  })

  test("lockEgress keeps the key-injection rules", async () => {
    const rules = { "api.anthropic.com": { headers: { "x-api-key": "${prime.secrets.K}" } } }
    handler = (req) =>
      req.method === "GET"
        ? Response.json({ policy: { allowlist: ["x"], rules } })
        : Response.json({})
    await prime.lockEgress("sbx_1", ["remote.example.com"])
    const put = seen.find((s) => s.method === "PUT")!
    expect(put.body).toEqual({ allowlist: ["remote.example.com"], denylist: null, rules })
  })

  test("provisionHost refuses an unconfigured provider before minting anything", async () => {
    const issued: string[] = []
    const err = await provisionHost({
      provisioner: new PrimeIntellectProvisioner({ apiKey: "", baseUrl: base }),
      controlPlane: {
        issueCredential: async (n) => {
          issued.push(n)
          return cred
        },
        recordProvisioned: async () => {},
        isOnline: async () => true,
        revoke: async () => {},
      },
      spec: { ...spec, harness: "mock" },
    }).catch((e) => e)
    expect(err).toBeInstanceOf(ProvisionError)
    expect(issued).toEqual([])
    expect(seen).toEqual([])
  })
})

describe("SailProvisioner", () => {
  const sail = new SailProvisioner({ apiKey: "sk-sail-test", appId: "app_1", baseUrl: base })
  const box = (state: string) => ({
    sailbox_id: "sb_1",
    name: `roamux-u-${cred.userId}-h-${cred.hostId}`,
    state,
  })

  test("disabled unless key AND app id are configured", () => {
    expect(new SailProvisioner({ apiKey: "k", appId: "", baseUrl: base }).isConfigured()).toBe(
      false,
    )
    expect(sail.isConfigured()).toBe(true)
  })

  test("create: saved policy with secret placeholder → sailbox → background exec", async () => {
    handler = (_req, path) => {
      if (path === "/egress-policies") return Response.json({ id: "ep_1" })
      if (path === "/sailboxes") return Response.json({ ...box("running"), created: true })
      return new Response(`${JSON.stringify({ type: "started", exec_request_id: "x" })}\n`)
    }
    const host = await sail.create(spec, cred)
    expect(host).toMatchObject({
      ref: "sb_1",
      hostId: cred.hostId,
      userId: "user-a",
      state: "running",
    })

    const [policy, created, exec] = seen as [Seen, Seen, Seen]
    expect(policy.auth).toBe("Bearer sk-sail-test")
    expect(JSON.stringify(policy.body)).toContain('"secret":"ANTHROPIC_API_KEY"')
    const c = created.body as Record<string, unknown>
    expect(c.egress_policy).toBe("ep_1")
    expect(c.max_lifetime_seconds).toBe(24 * 60 * 60)
    expect(c.memory_limit_gib).toBe(16)
    expect(JSON.stringify(c.env)).not.toContain(cred.hostSecret)
    const e = exec.body as Record<string, unknown>
    expect(e.background).toBe(true)
    expect(e.env).toEqual({ ROAMUX_HOST_SECRET: cred.hostSecret })
    expect(JSON.stringify(e.command)).not.toContain(cred.hostSecret)
    expect(allTraffic()).not.toContain(MODEL_KEY)
  })

  test("a bootstrap exec that exits non-zero fails the create", async () => {
    handler = (_req, path) => {
      if (path === "/egress-policies") return Response.json({ id: "ep_1" })
      if (path === "/sailboxes") return Response.json(box("running"))
      return new Response(`${JSON.stringify({ type: "exit", return_code: 2 })}\n`)
    }
    const err = await sail.create(spec, cred).catch((e) => e)
    expect(err).toBeInstanceOf(ProvisionError)
  })

  test("teardown terminates; idempotent on 404; list parses owner from name", async () => {
    handler = () => Response.json({})
    await sail.teardown("sb_1")
    expect(seen[0]).toMatchObject({ method: "POST", path: "/sailboxes/sb_1/terminate" })
    handler = () => new Response("", { status: 404 })
    await sail.teardown("sb_1")

    handler = () =>
      Response.json({
        data: [
          box("paused"),
          { sailbox_id: "sb_x", name: `roamux-u-user-b-h-${cred.hostId}`, state: "running" },
        ],
        has_more: false,
      })
    const hosts = await sail.list({ userId: "user-a" })
    expect(hosts.map((h) => [h.ref, h.state])).toEqual([["sb_1", "paused"]])
  })

  test("resume surfaces terminal_unavailable", async () => {
    handler = () => Response.json({ resume_state: "terminal_unavailable" })
    expect(await sail.resume("sb_1").catch((e) => e)).toBeInstanceOf(ProvisionError)
  })
})
