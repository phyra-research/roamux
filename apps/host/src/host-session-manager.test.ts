import { describe, expect, test } from "bun:test"
import { EventQueue, type HarnessAdapter, MockAgentAdapter } from "@openremote/agent-adapters"
import type { SessionEvent } from "@openremote/agent-adapters"
import type { AgentEvent } from "@openremote/protocol"
import { handleCommand } from "./command-handler.js"
import { HostSessionManager, SessionRejection } from "./host-session-manager.js"
import { HostStore } from "./store.js"

type Harness = {
  manager: HostSessionManager
  adapter: MockAgentAdapter
  store: HostStore
  /** Every event the multiplexed pump has yielded so far, in order. */
  seen: SessionEvent[]
  done: () => Promise<void>
}

function setup(opts: { maxSessions?: number; stepMs?: number; maxQueued?: number } = {}): Harness {
  const store = new HostStore(":memory:")
  store.approveProject({ id: "proj_demo", label: "demo", absPath: "/tmp/demo" })
  const adapter = new MockAgentAdapter({ seedSession: false, stepMs: opts.stepMs ?? 5 })
  const manager = new HostSessionManager(store, {
    maxSessions: opts.maxSessions,
    maxQueuedEventsPerSession: opts.maxQueued,
  })
  manager.register(adapter)
  const seen: SessionEvent[] = []
  const pump = (async () => {
    for await (const e of manager.events()) seen.push(e)
  })()
  return {
    manager,
    adapter,
    store,
    seen,
    done: async () => {
      await manager.shutdown()
      await pump
      store.close()
    },
  }
}

const create = (m: HostSessionManager) =>
  m.createSession({ projectId: "proj_demo", harnessType: "mock" })

const eventsFor = (seen: SessionEvent[], id: string): AgentEvent["type"][] =>
  seen.filter((e) => e.sessionId === id).map((e) => e.event.type)

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for condition")
    await Bun.sleep(5)
  }
}

const completed = (seen: SessionEvent[], id: string) =>
  eventsFor(seen, id).includes("agent.completed")

describe("HostSessionManager — parallel sessions (#137)", () => {
  test("3 concurrent sessions stream independently with per-session order", async () => {
    const h = setup()
    const ids = [
      (await create(h.manager)).id,
      (await create(h.manager)).id,
      (await create(h.manager)).id,
    ]
    expect(new Set(ids).size).toBe(3)
    for (const id of ids)
      await handleCommand(h.manager, { type: "prompt.send", sessionId: id, text: `task ${id}` })

    await until(() => ids.every((id) => completed(h.seen, id)))

    // Same scripted run in each session, in the same order, and nothing leaked
    // across sessions: each session's final message names its own prompt.
    const expected = eventsFor(h.seen, ids[0] as string)
    for (const id of ids) {
      expect(eventsFor(h.seen, id)).toEqual(expected)
      const messages = h.seen.filter(
        (e) => e.sessionId === id && e.event.type === "assistant.message",
      )
      expect(JSON.stringify(messages)).toContain(`task ${id}`)
    }
    // Interleaved, not serialized: some other session's event lands between a
    // session's first and last event.
    const first = h.seen.findIndex((e) => e.sessionId === ids[0])
    const last = h.seen.findLastIndex((e) => e.sessionId === ids[0])
    expect(h.seen.slice(first, last).some((e) => e.sessionId !== ids[0])).toBe(true)
    await h.done()
  })

  test("aborting one session leaves the other two running to completion", async () => {
    const h = setup({ stepMs: 20 })
    const [a, b, c] = [await create(h.manager), await create(h.manager), await create(h.manager)]
    for (const s of [a, b, c]) {
      await handleCommand(h.manager, { type: "prompt.send", sessionId: s.id, text: "long task" })
    }
    await Bun.sleep(30)
    await handleCommand(h.manager, { type: "session.abort", sessionId: b.id })
    await until(() => completed(h.seen, a.id) && completed(h.seen, c.id) && completed(h.seen, b.id))

    const text = (id: string) => JSON.stringify(h.seen.filter((e) => e.sessionId === id))
    expect(text(b.id)).toContain("Run stopped")
    expect(text(a.id)).not.toContain("Run stopped")
    expect(text(c.id)).not.toContain("Run stopped")
    expect(text(a.id)).toContain("This project is a sample repository")
    await h.done()
  })

  test("closing one session kills only its run and frees its slot", async () => {
    const h = setup({ stepMs: 20, maxSessions: 3 })
    const [a, b, c] = [await create(h.manager), await create(h.manager), await create(h.manager)]
    for (const s of [a, b, c]) {
      await handleCommand(h.manager, { type: "prompt.send", sessionId: s.id, text: "long task" })
    }
    await Bun.sleep(30)
    expect(h.adapter.isRunning(b.id)).toBe(true)

    const replies = await handleCommand(h.manager, { type: "session.close", sessionId: b.id })
    expect(h.adapter.isRunning(b.id)).toBe(false) // its run is gone
    const snap = replies[0]
    expect(snap?.kind === "sessions.snapshot" && snap.sessions.map((s) => s.id).sort()).toEqual(
      [a.id, c.id].sort(),
    )
    expect(h.manager.activeCount).toBe(2)

    await until(() => completed(h.seen, a.id) && completed(h.seen, c.id))
    const countB = eventsFor(h.seen, b.id).length
    await Bun.sleep(80)
    expect(eventsFor(h.seen, b.id).length).toBe(countB) // nothing after close

    // The freed slot is reusable; commands for the closed id are refused.
    await create(h.manager)
    await expect(
      handleCommand(h.manager, { type: "prompt.send", sessionId: b.id, text: "x" }),
    ).rejects.toMatchObject({ reason: "unknown_session" })
    await h.done()
  })

  test("max concurrent sessions is enforced", async () => {
    const h = setup({ maxSessions: 3 })
    await create(h.manager)
    await create(h.manager)
    await create(h.manager)
    const err = await create(h.manager).catch((e) => e)
    expect(err).toBeInstanceOf(SessionRejection)
    expect((err as SessionRejection).reason).toBe("limit")
    expect(h.manager.activeCount).toBe(3)
    await h.done()
  })

  test("adopted sessions (e.g. OpenCode's history) are listed but don't take a slot", async () => {
    const store = new HostStore(":memory:")
    store.approveProject({ id: "proj_demo", label: "demo", absPath: "/tmp/demo" })
    const adapter = new MockAgentAdapter({ seedSession: true, stepMs: 5 })
    const manager = new HostSessionManager(store, { maxSessions: 1 })
    manager.register(adapter)
    expect((await manager.listSessions()).map((s) => s.id)).toEqual(["mock-session-1"])
    expect(manager.activeCount).toBe(0)
    await manager.createSession({ projectId: "proj_demo", harnessType: "mock" })
    expect(manager.activeCount).toBe(1)
    await expect(
      manager.createSession({ projectId: "proj_demo", harnessType: "mock" }),
    ).rejects.toMatchObject({ reason: "limit" })
    // The adopted session is still controllable.
    await handleCommand(manager, { type: "session.abort", sessionId: "mock-session-1" })
    await manager.shutdown()
    store.close()
  })

  test("a crashed session fails alone; the others finish and it can be closed", async () => {
    const h = setup({ stepMs: 10 })
    const [a, b, c] = [await create(h.manager), await create(h.manager), await create(h.manager)]
    await handleCommand(h.manager, { type: "prompt.send", sessionId: a.id, text: "ok" })
    await handleCommand(h.manager, { type: "prompt.send", sessionId: b.id, text: "crash please" })
    await handleCommand(h.manager, { type: "prompt.send", sessionId: c.id, text: "ok" })
    await until(
      () =>
        completed(h.seen, a.id) &&
        completed(h.seen, c.id) &&
        eventsFor(h.seen, b.id).includes("agent.failed"),
    )
    const byId = new Map((await h.manager.listSessions()).map((s) => [s.id, s.status]))
    expect(byId.get(b.id)).toBe("error")
    expect(byId.get(a.id)).toBe("idle")
    expect(h.adapter.isRunning(b.id)).toBe(false) // no lingering run

    await h.manager.closeSession(b.id)
    expect(h.manager.activeCount).toBe(2)
    await h.done()
  })

  test("a harness whose event stream dies has its sessions failed and released; others keep going", async () => {
    const h = setup()
    const dying = new CrashingAdapter("dying")
    h.manager.register(dying)
    const doomed = await h.manager.createSession({ projectId: "proj_demo", harnessType: "dying" })
    const healthy = await create(h.manager)
    expect(h.manager.activeCount).toBe(2)

    dying.crash(new Error("boom"))
    await until(() => h.manager.activeCount === 1)
    expect(eventsFor(h.seen, doomed.id)).toContain("agent.failed")
    expect(dying.closed).toEqual([doomed.id]) // subprocess cleanup was attempted

    await handleCommand(h.manager, { type: "prompt.send", sessionId: healthy.id, text: "go" })
    await until(() => completed(h.seen, healthy.id))
    await h.done()
  })

  test("events from two harnesses are both pumped (no primary adapter)", async () => {
    const h = setup()
    const second = new MockAgentAdapter({ id: "mock-2", seedSession: false, stepMs: 5 })
    h.manager.register(second)
    const s1 = await create(h.manager)
    const s2 = await h.manager.createSession({ projectId: "proj_demo", harnessType: "mock-2" })
    await handleCommand(h.manager, { type: "prompt.send", sessionId: s1.id, text: "one" })
    await handleCommand(h.manager, { type: "prompt.send", sessionId: s2.id, text: "two" })
    await until(() => completed(h.seen, s1.id) && completed(h.seen, s2.id))
    await h.done()
  })

  test("per-session queue is bounded (oldest dropped, counted)", async () => {
    const store = new HostStore(":memory:")
    store.approveProject({ id: "proj_demo", label: "demo", absPath: "/tmp/demo" })
    const flood = new CrashingAdapter("flood")
    const manager = new HostSessionManager(store, { maxQueuedEventsPerSession: 10 })
    manager.register(flood)
    const s = await manager.createSession({ projectId: "proj_demo", harnessType: "flood" })
    const it = manager.events()[Symbol.asyncIterator]()
    // Nobody is consuming yet: push 50 events into one session.
    for (let i = 0; i < 50; i++) flood.push(s.id, { type: "assistant.delta", text: `${i}` })
    await Bun.sleep(10)
    expect(manager.droppedCount(s.id)).toBe(40)
    const first = await it.next()
    expect(first.value?.event).toEqual({ type: "assistant.delta", text: "40" })
    await manager.shutdown()
    store.close()
  })

  test("commands for a session this host doesn't own never reach a harness", async () => {
    const h = setup()
    const before = h.seen.length
    for (const cmd of [
      { type: "prompt.send", sessionId: "someone-elses", text: "rm -rf" },
      { type: "session.abort", sessionId: "someone-elses" },
      { type: "session.close", sessionId: "someone-elses" },
      { type: "diff.request", sessionId: "someone-elses" },
      {
        type: "permission.respond",
        sessionId: "someone-elses",
        permissionId: "p",
        response: "allow",
      },
    ] as const) {
      await expect(handleCommand(h.manager, cmd)).rejects.toMatchObject({
        reason: "unknown_session",
      })
    }
    expect((await h.adapter.listSessions()).length).toBe(0) // mock didn't autovivify
    expect(h.seen.length).toBe(before)
    await h.done()
  })
})

/** Minimal scripted harness whose event stream can be made to fail on demand. */
class CrashingAdapter implements HarnessAdapter {
  readonly displayName: string
  readonly name: string
  readonly closed: string[] = []
  private readonly queue = new EventQueue<SessionEvent>()
  private failure: Error | null = null
  private n = 0

  constructor(readonly id: string) {
    this.displayName = id
    this.name = id
  }
  push(sessionId: string, event: AgentEvent): void {
    this.queue.push({ sessionId, event })
  }
  crash(err: Error): void {
    this.failure = err
    this.queue.close()
  }
  async isInstalled() {
    return true
  }
  async start() {}
  async listSessions() {
    return []
  }
  async createSession(projectPath: string) {
    this.n += 1
    return { id: `${this.id}-${this.n}`, title: projectPath, status: "idle" as const }
  }
  async sendPrompt() {}
  async abortSession() {}
  async closeSession(id: string) {
    this.closed.push(id)
  }
  async requestDiff() {
    return { files: [] }
  }
  async respondToPermission() {}
  events(): AsyncIterable<SessionEvent> {
    const inner = this.queue[Symbol.asyncIterator]()
    return {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          const r = await inner.next()
          if (r.done && this.failure) throw this.failure
          return r
        },
      }),
    }
  }
  async stop() {
    this.queue.close()
  }
}
