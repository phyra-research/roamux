import { describe, expect, test } from "bun:test"
import { bootstrapScript, shq } from "./bootstrap.js"
import { egressAllowlist, repoHost } from "./egress.js"
import {
  type ControlPlane,
  TeardownFailedError,
  findOrphans,
  provisionHost,
  teardownWithRetry,
} from "./lifecycle.js"
import { Redactor } from "./redact.js"
import {
  type HostCredential,
  type HostProvisioner,
  ProvisionError,
  ProvisionSpecSchema,
  type ProvisionedHost,
  ProvisionerError,
} from "./types.js"

const SECRET = "host-secret-abcdefghijklmnop"
const MODEL_KEY = "sk-ant-FAKE-model-key-should-never-appear"

const spec = ProvisionSpecSchema.parse({
  userId: "u1",
  hostId: "h1",
  name: "cloud box",
  apiUrl: "https://remote.example.com",
  repo: { url: "https://github.com/acme/app.git", ref: "main" },
  harness: "claude-code",
  modelKeySecretName: "ANTHROPIC_API_KEY",
})

describe("ProvisionSpecSchema", () => {
  test("a real harness needs a model-key secret NAME", () => {
    const r = ProvisionSpecSchema.safeParse({ ...spec, modelKeySecretName: undefined })
    expect(r.success).toBe(false)
  })
  test("rejects a key VALUE in the name field and shell metacharacters in repo", () => {
    expect(ProvisionSpecSchema.safeParse({ ...spec, modelKeySecretName: MODEL_KEY }).success).toBe(
      false,
    )
    const evil = { ...spec, repo: { url: "https://x.com/a'; rm -rf /" } }
    expect(ProvisionSpecSchema.safeParse(evil).success).toBe(false)
  })
  test("defaults a lifetime cap as a billing backstop", () => {
    expect(spec.maxLifetimeMinutes).toBe(24 * 60)
  })
})

describe("bootstrapScript", () => {
  const script = bootstrapScript(spec, { caCertPath: "/mnt/sandboxd/platform-ca.pem" })
  test("runs the bootstrap steps in order", () => {
    const steps = [...script.matchAll(/^step (\S+)/gm)].map((m) => m[1])
    expect(steps).toEqual(["clone", "install", "auth", "daemon"])
    expect(script).toContain("ABLY_AUTH=host-token")
    expect(script).toContain("npm install -g '@anthropic-ai/claude-code'")
  })
  test("contains no secret values, only env names and a dummy key", () => {
    expect(script).not.toContain(SECRET)
    expect(script).not.toContain(MODEL_KEY)
    expect(script).toContain('"${ROAMUX_HOST_SECRET:?missing}"')
    expect(script).toContain("roamux-egress-injected")
  })
  test("mock harness skips install/auth of an agent CLI", () => {
    const s = bootstrapScript({ ...spec, harness: "mock" })
    expect(s).not.toContain("npm install")
  })
  test("shq quotes single quotes", () => {
    expect(shq("a'b")).toBe(`'a'"'"'b'`)
  })
})

describe("egress", () => {
  test("run phase = API + Ably + repo remote + model host only", () => {
    const run = egressAllowlist({
      apiUrl: spec.apiUrl,
      repoUrl: spec.repo.url,
      harness: "claude-code",
      phase: "run",
    })
    expect(run).toEqual([
      "remote.example.com",
      "*.ably.net",
      "*.ably.io",
      "*.ably-realtime.com",
      "github.com",
      "api.anthropic.com",
    ])
  })
  test("bootstrap phase adds package hosts; ssh remotes get :22", () => {
    const b = egressAllowlist({
      apiUrl: spec.apiUrl,
      repoUrl: "git@gitlab.com:acme/app.git",
      harness: "codex",
      phase: "bootstrap",
    })
    expect(b).toContain("registry.npmjs.org")
    expect(b).toContain("gitlab.com:22")
    expect(b).toContain("api.openai.com")
    expect(repoHost("ssh://git@host.dev:2222/x")).toBe("host.dev:2222")
  })
})

test("Redactor scrubs registered secrets", () => {
  const r = new Redactor().add(SECRET).add("short")
  const lines: string[] = []
  r.wrap((m) => lines.push(m))(`body={"hostSecret":"${SECRET}"} short`)
  expect(lines[0]).toBe(`body={"hostSecret":"[redacted]"} short`)
})

// ── lifecycle against an in-memory provisioner ──────────────────────────────

class MemProvisioner implements HostProvisioner {
  readonly id = "local" as const
  readonly displayName = "Mem"
  readonly trustTier = "local" as const
  hosts = new Map<string, ProvisionedHost>()
  failCreate = false
  teardownFailures = 0
  teardownCalls = 0
  locked: string[] | null = null
  isConfigured() {
    return true
  }
  async create(s: typeof spec) {
    const h: ProvisionedHost = {
      provider: "local",
      ref: `r-${s.hostId}`,
      hostId: s.hostId,
      userId: s.userId,
      name: s.name,
      state: "running",
    }
    this.hosts.set(h.ref, h)
    if (this.failCreate) throw new Error(`boom with ${SECRET}`)
    return h
  }
  async status(ref: string) {
    return this.hosts.get(ref) ?? null
  }
  async pause() {}
  async resume() {}
  async teardown(ref: string) {
    this.teardownCalls++
    if (this.teardownFailures-- > 0) throw new ProvisionerError("503", { retryable: true })
    this.hosts.delete(ref)
  }
  async list({ userId }: { userId: string }) {
    return [...this.hosts.values()].filter((h) => h.userId === userId)
  }
  async lockEgress(_ref: string, allow: string[]) {
    this.locked = allow
  }
}

class MemControlPlane implements ControlPlane {
  online = true
  revoked: string[] = []
  recorded: string[] = []
  async issueCredential(): Promise<HostCredential> {
    return { hostId: "h9", hostSecret: SECRET, userId: "u1" }
  }
  async recordProvisioned(c: HostCredential) {
    this.recorded.push(c.hostId)
  }
  async isOnline() {
    return this.online
  }
  async revoke(c: HostCredential) {
    this.revoked.push(c.hostId)
  }
}

const sleep = async () => {}
const input = { ...spec, harness: "mock" as const }

describe("provisionHost", () => {
  test("one call: create → record → online → egress locked", async () => {
    const p = new MemProvisioner()
    const cp = new MemControlPlane()
    const { host } = await provisionHost({ provisioner: p, controlPlane: cp, spec: input, sleep })
    expect(host.hostId).toBe("h9")
    expect(cp.recorded).toEqual(["h9"])
    expect(p.locked).not.toContain("registry.npmjs.org")
  })
  test("failure mid-create tears down what was created, revokes, scrubs secrets", async () => {
    const p = new MemProvisioner()
    p.failCreate = true
    const cp = new MemControlPlane()
    const logs: string[] = []
    const err = await provisionHost({
      provisioner: p,
      controlPlane: cp,
      spec: input,
      sleep,
      log: (m) => logs.push(m),
    }).catch((e) => e)
    expect(err).toBeInstanceOf(ProvisionError)
    expect(p.hosts.size).toBe(0)
    expect(cp.revoked).toEqual(["h9"])
    expect([...logs, err.message].join("\n")).not.toContain(SECRET)
  })
  test("never online → dial-out failure, cleaned up", async () => {
    const p = new MemProvisioner()
    const cp = new MemControlPlane()
    cp.online = false
    const err = await provisionHost({
      provisioner: p,
      controlPlane: cp,
      spec: input,
      sleep,
      onlineTimeoutMs: 5,
      pollMs: 1,
    }).catch((e) => e)
    expect(err.step).toBe("dial-out")
    expect(p.hosts.size).toBe(0)
  })
})

describe("teardownWithRetry", () => {
  test("retries transient failures, then verifies it is gone", async () => {
    const p = new MemProvisioner()
    await p.create({ ...spec })
    p.teardownFailures = 2
    await teardownWithRetry(p, "r-h1", { sleep })
    expect(p.teardownCalls).toBe(3)
    expect(p.hosts.size).toBe(0)
  })
  test("idempotent on an unknown ref", async () => {
    await teardownWithRetry(new MemProvisioner(), "nope", { sleep })
  })
  test("gives up loudly after N attempts (billing may continue)", async () => {
    const p = new MemProvisioner()
    await p.create({ ...spec })
    p.teardownFailures = 99
    const err = await teardownWithRetry(p, "r-h1", { sleep, attempts: 3 }).catch((e) => e)
    expect(err).toBeInstanceOf(TeardownFailedError)
    expect(err.message).toContain("roamux cloud cleanup")
  })
})

test("findOrphans flags running machines with no live roamux host", () => {
  const base = { provider: "local" as const, userId: "u1", name: "x" }
  const orphans = findOrphans(
    [
      { ...base, ref: "a", hostId: "h-a", state: "running" },
      { ...base, ref: "b", hostId: "h-b", state: "paused" },
      { ...base, ref: "c", hostId: "h-c", state: "terminated" },
    ],
    ["h-a"],
  )
  expect(orphans.map((o) => o.ref)).toEqual(["b"])
})
