import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  type AgentEvent,
  RelayToClientEnvelopeSchema,
  type RemoteCommand,
  createEnvelope,
  hostChannelScope,
  parseWith,
  serialize,
} from "@openremote/protocol"
import { startRelayServer } from "@openremote/relay/server"
import { HttpControlPlane } from "./http-control-plane.js"
import { findOrphans, provisionHost, teardownHost, teardownWithRetry } from "./lifecycle.js"
import { LocalProvisioner } from "./local-provisioner.js"
import { FakeControlPlane } from "./testing/fake-control-plane.js"
import { ProvisionError } from "./types.js"

/**
 * Provisioner CONTRACT tests against the LocalProvisioner (#139). Real pieces
 * end to end, except the model:
 *   provisionHost → device flow on a fake control plane → LocalProvisioner
 *   clones a repo + spawns a real `roamux host` daemon (MockAgentAdapter) →
 *   the daemon heartbeats online and dials out to an in-process relay →
 *   a browser-side client runs a session → teardown.
 */

const DAEMON = [
  process.execPath,
  resolve(import.meta.dir, "../../../apps/host/src/index.ts"),
  "host",
]
const FAKE_MODEL_KEY = "sk-ant-api03-FAKE-model-key-must-never-leak"

let relay: ReturnType<typeof startRelayServer>
let relayUrl: string
let cp: FakeControlPlane
let root: string
let repoUrl: string
const output: string[] = []
const frames: string[] = []
const savedModelKey = process.env.ANTHROPIC_API_KEY

/** A git repo on disk to clone (file://), standing in for the user's remote. */
function makeRepo(dir: string): string {
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: dir,
    })
    if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed`)
  }
  git("init", "-q", "-b", "main")
  writeFileSync(join(dir, "README.md"), "# demo\n")
  git("add", ".")
  git("commit", "-q", "-m", "init")
  return `file://${dir}`
}

beforeAll(() => {
  // The caller's shell holds a model key: a provisioned daemon must not inherit it.
  process.env.ANTHROPIC_API_KEY = FAKE_MODEL_KEY
  relay = startRelayServer({ port: 0, hostname: "127.0.0.1" })
  relayUrl = `ws://127.0.0.1:${relay.server.port}`
  cp = new FakeControlPlane()
  root = mkdtempSync(join(tmpdir(), "roamux-prov-"))
  const repoDir = join(root, "origin")
  Bun.spawnSync(["mkdir", "-p", repoDir])
  repoUrl = makeRepo(repoDir)
})

afterAll(() => {
  // why: assigning undefined to process.env stores the string "undefined".
  if (savedModelKey === undefined) Reflect.deleteProperty(process.env, "ANTHROPIC_API_KEY")
  else process.env.ANTHROPIC_API_KEY = savedModelKey
  relay.server.stop(true)
  cp.stop()
  rmSync(root, { recursive: true, force: true })
})

function provisionerFor(token: string, daemonCommand = DAEMON): LocalProvisioner {
  return new LocalProvisioner({
    stateDir: join(root, "state"),
    daemonCommand,
    extraEnv: { TRANSPORT: "ws", RELAY_URL: relayUrl, HOST_PAIRING_TOKEN: token },
    onOutput: (line) => output.push(line),
    readyMs: 300,
  })
}

function controlPlane(): HttpControlPlane {
  return new HttpControlPlane({ apiUrl: cp.url, sleep: (ms) => Bun.sleep(Math.min(ms, 5)) })
}

async function provision(token: string, userId: string, provisioner = provisionerFor(token)) {
  cp.approveAs = userId
  const logs: string[] = []
  const res = await provisionHost({
    provisioner,
    controlPlane: controlPlane(),
    spec: { name: `box-${token}`, apiUrl: cp.url, repo: { url: repoUrl }, harness: "mock" },
    log: (m) => logs.push(m),
    pollMs: 50,
    onlineTimeoutMs: 15_000,
  })
  output.push(...logs)
  return { ...res, provisioner }
}

/** Minimal browser-side relay client that records every raw frame it sees. */
class Client {
  private ws!: WebSocket
  readonly events: { sessionId?: string; event: AgentEvent }[] = []
  readonly sessions = new Set<string>()

  async open(token: string): Promise<this> {
    this.ws = new WebSocket(`${relayUrl}/client`)
    await new Promise<void>((res, rej) => {
      this.ws.onopen = () => res()
      this.ws.onerror = () => rej(new Error("ws error"))
    })
    this.ws.onmessage = (ev) => {
      const raw = String(ev.data)
      frames.push(raw)
      const parsed = parseWith(RelayToClientEnvelopeSchema, raw)
      if (!parsed.ok) return
      const m = parsed.value.message
      if (m.kind === "event")
        this.events.push({ sessionId: parsed.value.sessionId, event: m.event })
      if (m.kind === "sessions.snapshot") for (const s of m.sessions) this.sessions.add(s.id)
    }
    this.send({ kind: "client.hello", token })
    await Bun.sleep(100)
    return this
  }

  private send(message: unknown): void {
    const raw = serialize(createEnvelope(message as never, { deviceId: "browser" }))
    frames.push(raw)
    this.ws.send(raw)
  }

  command(command: RemoteCommand): void {
    this.send({ kind: "command", command })
  }

  async until(pred: () => boolean, ms = 8000): Promise<void> {
    const deadline = Date.now() + ms
    while (!pred()) {
      if (Date.now() > deadline) throw new Error("timeout")
      await Bun.sleep(20)
    }
  }

  close(): void {
    this.ws.close()
  }
}

/** The daemon approves DEFAULT_PROJECT_PATH (= <workdir>/repo) under this id. */
function projectIdFor(hostId: string): string {
  const abs = join(root, "state", `local-${hostId}`, "repo")
  return `proj_${createHash("sha256").update(abs).digest("hex").slice(0, 12)}`
}

describe("LocalProvisioner contract", () => {
  test("one call provisions a host that is online in list_hosts and runs a session; teardown removes it", async () => {
    const { host, credential, provisioner } = await provision("tok-e2e", "user-a")

    // Shows up like a laptop: online, owned by user-a, tagged as provisioned.
    const listed = cp.listHosts("user-a").find((h) => h.hostId === credential.hostId)
    expect(listed?.status).toBe("online")
    expect(listed?.provisioned).toEqual({ provider: "local", ref: host.ref, trustTier: "local" })
    expect((await provisioner.status(host.ref))?.state).toBe("running")

    // A mock session end to end, from a browser-side client over the relay.
    const client = await new Client().open("tok-e2e")
    client.command({
      type: "session.create",
      projectId: projectIdFor(credential.hostId),
      harnessType: "mock",
    })
    await client.until(() => client.sessions.size > 0)
    const [sessionId] = [...client.sessions] as [string]
    client.command({ type: "prompt.send", sessionId, text: "hello from the cloud" })
    await client.until(() =>
      client.events.some((e) => e.sessionId === sessionId && e.event.type === "agent.completed"),
    )
    client.close()

    // Teardown: process gone, nothing left at the provider, credential revoked.
    await teardownHost({ provisioner, controlPlane: controlPlane(), credential, ref: host.ref })
    expect(await provisioner.status(host.ref)).toBeNull()
    expect(await provisioner.list({ userId: "user-a" })).toEqual([])
    const after = cp.listHosts("user-a").find((h) => h.hostId === credential.hostId)
    expect(after?.revoked).toBe(true)
    expect(after?.status).toBe("offline")

    // Idempotent: a second teardown is a no-op, not an error.
    await teardownHost({ provisioner, controlPlane: controlPlane(), credential, ref: host.ref })
    await teardownWithRetry(provisioner, host.ref)
  }, 30_000)

  test("no secret appears in logs or protocol frames", () => {
    // Runs after the e2e test above, which filled `output` and `frames`.
    const everything = [...output, ...frames].join("\n")
    expect(output.length).toBeGreaterThan(0)
    expect(frames.length).toBeGreaterThan(0)
    for (const h of cp.hosts.values()) expect(everything).not.toContain(h.secret)
    expect(everything).not.toContain(FAKE_MODEL_KEY)
  })

  test("a bad repo fails at clone and leaves nothing behind", async () => {
    cp.approveAs = "user-a"
    const provisioner = provisionerFor("tok-badrepo")
    const err = await provisionHost({
      provisioner,
      controlPlane: controlPlane(),
      spec: {
        name: "bad",
        apiUrl: cp.url,
        repo: { url: `file://${root}/does-not-exist` },
        harness: "mock",
      },
      pollMs: 50,
    }).catch((e) => e)
    expect(err).toBeInstanceOf(ProvisionError)
    expect(err.step).toBe("clone")
    expect(await provisioner.list({ userId: "user-a" })).toEqual([])
    // The credential minted for it was revoked, so it can never dial in.
    expect(cp.liveHostIds("user-a")).toEqual([])
  }, 20_000)

  test("a daemon that crashes during bootstrap is cleaned up", async () => {
    cp.approveAs = "user-a"
    const crashing = provisionerFor("tok-crash", [process.execPath, "-e", "process.exit(3)"])
    const err = await provisionHost({
      provisioner: crashing,
      controlPlane: controlPlane(),
      spec: { name: "crash", apiUrl: cp.url, repo: { url: repoUrl }, harness: "mock" },
      pollMs: 50,
    }).catch((e) => e)
    expect(err).toBeInstanceOf(ProvisionError)
    expect(err.step).toBe("daemon")
    expect(await crashing.list({ userId: "user-a" })).toEqual([])
    expect(cp.liveHostIds("user-a")).toEqual([])
  }, 20_000)

  test("per-user isolation: a user only sees and controls their own hosts", async () => {
    const a = await provision("tok-iso-a", "user-a")
    const b = await provision("tok-iso-b", "user-b")
    try {
      expect(cp.listHosts("user-a").map((h) => h.hostId)).not.toContain(b.credential.hostId)
      expect(cp.listHosts("user-b").map((h) => h.hostId)).not.toContain(a.credential.hostId)
      const aRefs = (await a.provisioner.list({ userId: "user-a" })).map((h) => h.ref)
      expect(aRefs).toEqual([a.host.ref])

      // A's credential can't tear down B's machine; B's host keeps running.
      const err = await teardownHost({
        provisioner: a.provisioner,
        controlPlane: controlPlane(),
        credential: a.credential,
        ref: b.host.ref,
      }).catch((e) => e)
      expect(err).toBeInstanceOf(ProvisionError)
      expect((await b.provisioner.status(b.host.ref))?.state).toBe("running")

      // The Ably scope a host token gets covers only its own user + host.
      const scope = hostChannelScope(a.credential.hostId, "user-a")
      expect(scope.startsWith("openremote:user:user-a:host:")).toBe(true)
      expect(scope).not.toContain("user-b")
    } finally {
      for (const x of [a, b]) {
        await teardownHost({
          provisioner: x.provisioner,
          controlPlane: controlPlane(),
          credential: x.credential,
          ref: x.host.ref,
        })
      }
    }
  }, 40_000)

  test("a leaked machine is detectable and cleanup stops it", async () => {
    const { host, credential, provisioner } = await provision("tok-leak", "user-a")
    // Simulate the CLI losing track (crash between steps): the roamux host is
    // revoked but the machine is still running and billing.
    await controlPlane().revoke(credential)
    const orphans = findOrphans(
      await provisioner.list({ userId: "user-a" }),
      cp.liveHostIds("user-a"),
    )
    expect(orphans.map((o) => o.ref)).toEqual([host.ref])

    for (const o of orphans) await teardownWithRetry(provisioner, o.ref)
    expect(await provisioner.list({ userId: "user-a" })).toEqual([])
  }, 30_000)

  test("pause and resume", async () => {
    const { host, credential, provisioner } = await provision("tok-pause", "user-a")
    await provisioner.pause(host.ref)
    expect((await provisioner.status(host.ref))?.state).toBe("paused")
    await provisioner.resume(host.ref)
    expect((await provisioner.status(host.ref))?.state).toBe("running")
    await teardownHost({ provisioner, controlPlane: controlPlane(), credential, ref: host.ref })
  }, 30_000)
})
