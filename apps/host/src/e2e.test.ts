import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { MockAgentAdapter } from "@openremote/agent-adapters"
import {
  type AgentEvent,
  type RelayToClientEnvelope,
  RelayToClientEnvelopeSchema,
  type RemoteCommand,
  createEnvelope,
  parseWith,
  serialize,
} from "@openremote/protocol"
import { startRelayServer } from "@openremote/relay/server"
import { HostSessionManager } from "./host-session-manager.js"
import { RelayConnection } from "./relay-connection.js"
import { HostStore } from "./store.js"

/**
 * Full vertical slice over REAL WebSockets:
 *   MockAgentAdapter → RelayConnection (host) → relay → raw WS (browser)
 * plus commands flowing the other way. This is the automated version of the
 * milestone-1 acceptance test.
 */

/** Wrap an adapter in a HostSessionManager (its own in-memory store) for tests. */
function managerFor(
  a: MockAgentAdapter,
  s: HostStore = new HostStore(":memory:"),
): HostSessionManager {
  s.approveProject({ id: "proj_demo", label: "demo", absPath: "/tmp/demo" })
  const m = new HostSessionManager(s)
  m.register(a)
  return m
}

const PAIRING_TOKEN = "e2e-token-123"

let relay: ReturnType<typeof startRelayServer>
let port: number
let adapter: MockAgentAdapter
let store: HostStore
let host: RelayConnection

/** A tiny browser-side client for the test: connects, pairs, records events. */
class TestClient {
  private ws: WebSocket
  readonly events: { sessionId?: string; sequence?: number; event: AgentEvent }[] = []
  readonly messages: RelayToClientEnvelope["message"][] = []
  private waiters: Array<() => void> = []

  constructor(url: string) {
    this.ws = new WebSocket(url)
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve()
      this.ws.onerror = () => reject(new Error("client ws error"))
      this.ws.onmessage = (ev) => this.onMessage(typeof ev.data === "string" ? ev.data : "")
    })
  }

  private onMessage(raw: string): void {
    const parsed = parseWith(RelayToClientEnvelopeSchema, raw)
    if (!parsed.ok) return
    this.messages.push(parsed.value.message)
    if (parsed.value.message.kind === "event") {
      this.events.push({
        sessionId: parsed.value.sessionId,
        sequence: parsed.value.sequence,
        event: parsed.value.message.event,
      })
    }
    for (const w of this.waiters.splice(0)) w()
  }

  pair(token: string): void {
    this.ws.send(
      serialize(createEnvelope({ kind: "client.hello", token }, { deviceId: "browser" })),
    )
  }

  command(command: RemoteCommand): void {
    this.ws.send(serialize(createEnvelope({ kind: "command", command }, { deviceId: "browser" })))
  }

  /** Send a command with a FIXED messageId, to simulate transport redelivery. */
  commandWithId(command: RemoteCommand, messageId: string): void {
    this.ws.send(
      serialize(createEnvelope({ kind: "command", command }, { deviceId: "browser", messageId })),
    )
  }

  /** Resolve once `predicate` over collected event types is satisfied. */
  waitForEvent(
    predicate: (types: AgentEvent["type"][]) => boolean,
    timeoutMs = 5000,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (predicate(this.events.map((e) => e.event.type))) {
          resolve()
          return true
        }
        return false
      }
      if (check()) return
      const timer = setTimeout(() => reject(new Error("timeout waiting for event")), timeoutMs)
      const tick = () => {
        if (check()) clearTimeout(timer)
        else this.waiters.push(tick)
      }
      this.waiters.push(tick)
    })
  }

  close(): void {
    this.ws.close()
  }
}

beforeAll(async () => {
  relay = startRelayServer({ port: 0, hostname: "127.0.0.1" })
  port = relay.server.port ?? 0

  adapter = new MockAgentAdapter({ seedSession: true, stepMs: 10 })
  store = new HostStore(":memory:")
  await adapter.start()

  host = new RelayConnection({
    relayUrl: `ws://127.0.0.1:${port}`,
    manager: managerFor(adapter, store),
    store,
    deviceId: "host-dev",
    pairingToken: PAIRING_TOKEN,
    hostInfo: () => ({
      deviceId: "host-dev",
      name: "e2e-mac",
      online: true,
      adapter: "mock",
      activeSessions: 1,
    }),
  })
  host.start()
  // Give the host a moment to dial the relay and send hello.
  await new Promise((r) => setTimeout(r, 150))
})

afterAll(async () => {
  host.stop()
  await adapter.stop()
  store.close()
  relay.server.stop(true)
})

describe("vertical slice (milestone 1)", () => {
  test("browser pairs, sees host online and the seeded session", async () => {
    const client = new TestClient(`ws://127.0.0.1:${port}/client`)
    await client.open()
    client.pair(PAIRING_TOKEN)
    client.command({ type: "sessions.list" })

    await new Promise((r) => setTimeout(r, 150))

    const hostsList = client.messages.find((m) => m.kind === "hosts.list")
    expect(hostsList).toBeDefined()
    if (hostsList?.kind === "hosts.list") {
      expect(hostsList.hosts[0]?.name).toBe("e2e-mac")
      expect(hostsList.hosts[0]?.online).toBe(true)
    }

    const snapshot = client.messages.find((m) => m.kind === "sessions.snapshot")
    expect(snapshot).toBeDefined()
    if (snapshot?.kind === "sessions.snapshot") {
      expect(snapshot.sessions.some((s) => s.id === "mock-session-1")).toBe(true)
    }
    client.close()
  })

  test("prompt from browser streams events back with increasing sequence numbers", async () => {
    const client = new TestClient(`ws://127.0.0.1:${port}/client`)
    await client.open()
    client.pair(PAIRING_TOKEN)
    await new Promise((r) => setTimeout(r, 80))

    client.command({
      type: "prompt.send",
      sessionId: "mock-session-1",
      text: "Inspect this repository and tell me what it does.",
    })

    await client.waitForEvent((types) => types.includes("agent.completed"))

    const types = client.events.map((e) => e.event.type)
    expect(types).toContain("tool.started")
    expect(types).toContain("tool.completed")
    expect(types).toContain("assistant.message")
    expect(types).toContain("agent.completed")

    // Sequence numbers for this session must be strictly increasing.
    const seqs = client.events
      .filter((e) => e.sessionId === "mock-session-1")
      .map((e) => e.sequence ?? 0)
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!)
    }
    client.close()
  })

  test("stop aborts a running session remotely", async () => {
    const slowAdapter = new MockAgentAdapter({ seedSession: true, stepMs: 120 })
    await slowAdapter.start()
    const conn = new RelayConnection({
      relayUrl: `ws://127.0.0.1:${port}`,
      manager: managerFor(slowAdapter),
      store: new HostStore(":memory:"),
      deviceId: "host-2",
      pairingToken: "stop-token",
      hostInfo: () => ({
        deviceId: "host-2",
        name: "stop-mac",
        online: true,
        adapter: "mock",
        activeSessions: 1,
      }),
    })
    conn.start()
    await new Promise((r) => setTimeout(r, 150))

    const client = new TestClient(`ws://127.0.0.1:${port}/client`)
    await client.open()
    client.pair("stop-token")
    await new Promise((r) => setTimeout(r, 80))

    client.command({ type: "prompt.send", sessionId: "mock-session-1", text: "long task" })
    await new Promise((r) => setTimeout(r, 200))
    client.command({ type: "session.abort", sessionId: "mock-session-1" })

    await client.waitForEvent((types) => types.includes("agent.completed"))
    expect(client.events.map((e) => e.event.type)).toContain("agent.completed")

    client.close()
    conn.stop()
    await slowAdapter.stop()
  })

  test("permission request reaches browser; allow flows back and resumes (milestone 2)", async () => {
    const permAdapter = new MockAgentAdapter({ seedSession: true, stepMs: 10 })
    await permAdapter.start()
    const conn = new RelayConnection({
      relayUrl: `ws://127.0.0.1:${port}`,
      manager: managerFor(permAdapter),
      store: new HostStore(":memory:"),
      deviceId: "host-3",
      pairingToken: "perm-token",
      hostInfo: () => ({
        deviceId: "host-3",
        name: "perm-mac",
        online: true,
        adapter: "mock",
        activeSessions: 1,
      }),
    })
    conn.start()
    await new Promise((r) => setTimeout(r, 150))

    const client = new TestClient(`ws://127.0.0.1:${port}/client`)
    await client.open()
    client.pair("perm-token")
    await new Promise((r) => setTimeout(r, 80))

    client.command({
      type: "prompt.send",
      sessionId: "mock-session-1",
      text: "ask permission before running tests",
    })

    await client.waitForEvent((types) => types.includes("permission.requested"))
    const req = client.events.find((e) => e.event.type === "permission.requested")
    const permissionId =
      req && req.event.type === "permission.requested" ? req.event.permissionId : ""
    expect(permissionId).not.toBe("")

    client.command({
      type: "permission.respond",
      sessionId: "mock-session-1",
      permissionId,
      response: "allow",
    })

    await client.waitForEvent((types) => types.includes("agent.completed"))
    const types = client.events.map((e) => e.event.type)
    expect(types).toContain("permission.resolved")
    expect(types).toContain("terminal.output")
    expect(types).toContain("agent.completed")

    client.close()
    conn.stop()
    await permAdapter.stop()
  })

  test("duplicate command delivery is a no-op (idempotency)", async () => {
    const dupAdapter = new MockAgentAdapter({ seedSession: true, stepMs: 10 })
    await dupAdapter.start()
    const conn = new RelayConnection({
      relayUrl: `ws://127.0.0.1:${port}`,
      manager: managerFor(dupAdapter),
      store: new HostStore(":memory:"),
      deviceId: "host-dup",
      pairingToken: "dup-token",
      hostInfo: () => ({
        deviceId: "host-dup",
        name: "dup-mac",
        online: true,
        adapter: "mock",
        activeSessions: 1,
      }),
    })
    conn.start()
    await new Promise((r) => setTimeout(r, 150))

    const client = new TestClient(`ws://127.0.0.1:${port}/client`)
    await client.open()
    client.pair("dup-token")
    await new Promise((r) => setTimeout(r, 80))

    // Send the SAME command (same messageId) twice — a redelivery.
    const messageId = "dup-msg-1"
    const cmd: RemoteCommand = {
      type: "prompt.send",
      sessionId: "mock-session-1",
      text: "do the thing",
    }
    client.commandWithId(cmd, messageId)
    client.commandWithId(cmd, messageId)

    await client.waitForEvent((types) => types.includes("agent.completed"))
    await new Promise((r) => setTimeout(r, 60))

    // Exactly one run should have executed despite the duplicate delivery.
    const runStarts = client.events.filter((e) => e.event.type === "run.started").length
    const completes = client.events.filter((e) => e.event.type === "agent.completed").length
    expect(runStarts).toBe(1)
    expect(completes).toBe(1)

    client.close()
    conn.stop()
    await dupAdapter.stop()
  })

  // ── #29 recovery: a client that (re)joins gets a fresh snapshot ────────────
  test("late-joining client rehydrates sessions on connect (recovery)", async () => {
    // A brand-new client connecting to the already-running host+relay (from
    // beforeAll) must receive the current session snapshot without any prior
    // state — this is what a phone refresh / device switch relies on.
    const late = new TestClient(`ws://127.0.0.1:${port}/client`)
    await late.open()
    late.pair(PAIRING_TOKEN)
    late.command({ type: "sessions.list" })
    await new Promise((r) => setTimeout(r, 150))

    const snap = late.messages.find((m) => m.kind === "sessions.snapshot")
    expect(snap).toBeDefined()
    if (snap?.kind === "sessions.snapshot") {
      // The seeded session is still there — state survived the client's absence.
      expect(snap.sessions.some((s) => s.id === "mock-session-1")).toBe(true)
    }
    late.close()
  })

  // ── #31 acceptance subset: New Session flow end to end ─────────────────────
  test("client lists projects, creates a session, and it runs (acceptance)", async () => {
    const client = new TestClient(`ws://127.0.0.1:${port}/client`)
    await client.open()
    client.pair(PAIRING_TOKEN)
    await new Promise((r) => setTimeout(r, 80))

    // 1. Ask the host for its approved projects + installed harnesses.
    client.command({ type: "projects.list" })
    await new Promise((r) => setTimeout(r, 120))
    const projSnap = client.messages.find((m) => m.kind === "projects.snapshot")
    expect(projSnap).toBeDefined()
    if (projSnap?.kind !== "projects.snapshot") return
    expect(projSnap.capabilities.projects.length).toBeGreaterThan(0)
    expect(projSnap.capabilities.harnesses.some((h) => h.id === "mock")).toBe(true)

    // 2. Create a session against the first approved project + harness.
    const projectId = projSnap.capabilities.projects[0]!.id
    client.command({
      type: "session.create",
      projectId,
      harnessType: "mock",
      initialPrompt: "inspect this repo",
    })

    // 3. The new session runs and streams to completion.
    await client.waitForEvent((types) => types.includes("agent.completed"), 8000)
    const types = client.events.map((e) => e.event.type)
    expect(types).toContain("assistant.message")
    expect(types).toContain("agent.completed")
    client.close()
  })
})

// ── #137 parallel sessions over the real relay ───────────────────────────────

/** Start a host (own store + mock harness) on the shared relay under `token`. */
async function startHost(token: string, opts: { maxSessions?: number } = {}) {
  const a = new MockAgentAdapter({ seedSession: false, stepMs: 10 })
  const s = new HostStore(":memory:")
  s.approveProject({ id: "proj_demo", label: "demo", absPath: "/tmp/demo" })
  const m = new HostSessionManager(s, { maxSessions: opts.maxSessions })
  m.register(a)
  const conn = new RelayConnection({
    relayUrl: `ws://127.0.0.1:${port}`,
    manager: m,
    store: s,
    deviceId: `host-${token}`,
    pairingToken: token,
    snapshotDebounceMs: 10,
    hostInfo: () => ({
      deviceId: `host-${token}`,
      name: token,
      online: true,
      adapter: "mock",
      activeSessions: m.activeCount,
      maxSessions: m.maxSessions,
    }),
  })
  conn.start()
  await new Promise((r) => setTimeout(r, 150))
  return {
    manager: m,
    stop: async () => {
      conn.stop()
      await m.shutdown()
      s.close()
    },
  }
}

async function pairedClient(token: string): Promise<TestClient> {
  const c = new TestClient(`ws://127.0.0.1:${port}/client`)
  await c.open()
  c.pair(token)
  await new Promise((r) => setTimeout(r, 80))
  return c
}

/** Create a session from the client and return its id (from the snapshot diff). */
async function createFromClient(c: TestClient, known: Set<string>): Promise<string> {
  c.command({ type: "session.create", projectId: "proj_demo", harnessType: "mock" })
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    for (const m of c.messages) {
      if (m.kind !== "sessions.snapshot") continue
      const fresh = m.sessions.find((s) => !known.has(s.id))
      if (fresh) {
        known.add(fresh.id)
        return fresh.id
      }
    }
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error("session was not created")
}

const doneIn = (c: TestClient, id: string) =>
  c.events.some((e) => e.sessionId === id && e.event.type === "agent.completed")

describe("parallel sessions (#137)", () => {
  test("3 sessions stream concurrently; sequences are per session; limit + close", async () => {
    const host = await startHost("par-token", { maxSessions: 3 })
    const client = await pairedClient("par-token")
    const known = new Set<string>()
    const ids = [
      await createFromClient(client, known),
      await createFromClient(client, known),
      await createFromClient(client, known),
    ]
    for (const id of ids) client.command({ type: "prompt.send", sessionId: id, text: `job ${id}` })
    await client.waitForEvent(() => ids.every((id) => doneIn(client, id)), 8000)

    for (const id of ids) {
      // Each session's sequence numbers are its own: 1, 2, 3, … with no gaps,
      // even though the three streams were interleaved on one connection.
      const seqs = client.events.filter((e) => e.sessionId === id).map((e) => e.sequence)
      expect(seqs).toEqual(seqs.map((_, i) => i + 1))
    }

    // A 4th session is refused with a readable reason.
    client.command({ type: "session.create", projectId: "proj_demo", harnessType: "mock" })
    await client.waitForEvent(() => client.messages.some((m) => m.kind === "command.rejected"))
    const rejected = client.messages.find((m) => m.kind === "command.rejected")
    expect(rejected?.kind === "command.rejected" && rejected.reason).toBe("limit")

    // Closing one: the list updates live, the others still run.
    const [gone, ...kept] = ids as [string, string, string]
    client.command({ type: "session.close", sessionId: gone })
    await new Promise((r) => setTimeout(r, 100))
    const lastSnap = client.messages.filter((m) => m.kind === "sessions.snapshot").at(-1)
    expect(
      lastSnap?.kind === "sessions.snapshot" && lastSnap.sessions.map((s) => s.id).sort(),
    ).toEqual([...kept].sort())
    // The relay re-broadcasts host.state as hosts.list: live load is visible.
    const hostsMsg = client.messages.filter((m) => m.kind === "hosts.list").at(-1)
    const info = hostsMsg?.kind === "hosts.list" ? hostsMsg.hosts[0] : undefined
    expect(info?.activeSessions).toBe(2)
    expect(info?.maxSessions).toBe(3)

    const before = client.events.length
    client.command({ type: "prompt.send", sessionId: kept[0], text: "again" })
    await client.waitForEvent(
      () =>
        client.events
          .slice(before)
          .some((e) => e.sessionId === kept[0] && e.event.type === "agent.completed"),
      8000,
    )
    client.close()
    await host.stop()
  })

  test("per-user isolation: a client only sees and controls its own host's sessions", async () => {
    const hostA = await startHost("user-a-token")
    const hostB = await startHost("user-b-token")
    const alice = await pairedClient("user-a-token")
    const bob = await pairedClient("user-b-token")

    const aIds = new Set<string>()
    const bIds = new Set<string>()
    const a1 = await createFromClient(alice, aIds)
    const b1 = await createFromClient(bob, bIds)
    alice.command({ type: "prompt.send", sessionId: a1, text: "alice's job" })
    bob.command({ type: "prompt.send", sessionId: b1, text: "bob's job" })
    await alice.waitForEvent(() => doneIn(alice, a1), 8000)
    await bob.waitForEvent(() => doneIn(bob, b1), 8000)

    // Nobody sees the other's events or sessions.
    expect(alice.events.every((e) => e.sessionId === undefined || aIds.has(e.sessionId))).toBe(true)
    expect(bob.events.every((e) => e.sessionId === undefined || bIds.has(e.sessionId))).toBe(true)
    for (const m of alice.messages) {
      if (m.kind === "sessions.snapshot") expect(m.sessions.some((s) => bIds.has(s.id))).toBe(false)
    }
    expect(JSON.stringify(alice.messages)).not.toContain("bob's job")

    // Alice naming Bob's session id is refused by HER host and never reaches Bob's.
    await new Promise((r) => setTimeout(r, 100)) // let Bob's trailing run.completed land
    const bobEventsBefore = bob.events.length
    alice.command({ type: "prompt.send", sessionId: b1, text: "hijack" })
    alice.command({ type: "session.close", sessionId: b1 })
    await alice.waitForEvent(
      () => alice.messages.filter((m) => m.kind === "command.rejected").length >= 2,
    )
    for (const m of alice.messages) {
      if (m.kind === "command.rejected") expect(m.reason).toBe("unknown_session")
    }
    await new Promise((r) => setTimeout(r, 100))
    expect(bob.events.length).toBe(bobEventsBefore)
    expect(hostB.manager.activeCount).toBe(1)

    alice.close()
    bob.close()
    await hostA.stop()
    await hostB.stop()
  })
})
