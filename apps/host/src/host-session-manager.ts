import type { HarnessAdapter, SessionEvent } from "@openremote/agent-adapters"
import type { AgentEvent, AgentSession, HostCapabilities } from "@openremote/protocol"
import type { HostStore } from "./store.js"
import { WorktreeError, type WorktreeManager, type WorktreeOutcome } from "./worktrees.js"

/** What happened when a session ended (sent to clients as `session.closed`). */
export type SessionEnded = {
  sessionId: string
  worktree?: WorktreeOutcome
}

/** Why the manager refused a request — mirrors `command.rejected.reason`. */
export type RejectionReason = "limit" | "unknown_session" | "invalid"

/**
 * A refusal the client should see (sent back as `command.rejected`). Only these
 * host-authored messages go on the wire — raw harness errors may contain local
 * paths, so those are logged on the host, never forwarded (CLAUDE.md §3).
 */
export class SessionRejection extends Error {
  constructor(
    readonly reason: RejectionReason,
    message: string,
    readonly sessionId?: string,
  ) {
    super(message)
    this.name = "SessionRejection"
  }
}

export type HostSessionManagerOptions = {
  /** Max concurrently live sessions on this host (HOST_MAX_SESSIONS). */
  maxSessions?: number
  /**
   * Per-session cap on events waiting to be forwarded. Bounds memory if one
   * session floods faster than the transport drains; the oldest are dropped.
   */
  maxQueuedEventsPerSession?: number
  /** Enables per-session git worktrees (#138). Without it, `worktree: true` is refused. */
  worktrees?: WorktreeManager
  log?: (msg: string) => void
}

export const DEFAULT_MAX_SESSIONS = 8
export const DEFAULT_MAX_QUEUED_EVENTS_PER_SESSION = 1000
/** How many closed ids we remember (so a harness that still lists them, like
 * OpenCode, doesn't get them re-adopted). Bounded so it can't grow forever. */
const MAX_REMEMBERED_CLOSED = 1000

/**
 * `started`: created by this daemon (counts toward `maxSessions`). Adopted
 * sessions — ones a harness already knew about, e.g. OpenCode's history — are
 * listed and controllable but don't take a slot; otherwise a long OpenCode
 * history would block every new session.
 */
type Managed = { session: AgentSession; adapter: HarnessAdapter; started: boolean }

/**
 * HostSessionManager — owns every daemon-side session on this host (Beta §6, #137).
 *
 * - **Guardrail:** `createSession` only launches an INSTALLED harness on an
 *   APPROVED project (clients send a projectId, never a path — Beta §13.2), and
 *   only while under `maxSessions` (sessions this daemon started; adopted
 *   ones don't count).
 * - **Ownership:** each live session is tracked with the adapter that runs it,
 *   so commands route to *that* session's harness (no "primary adapter").
 *   Commands for a session this host doesn't own are rejected before any
 *   adapter sees them. Sessions a harness already knows about (OpenCode's
 *   existing ones, the mock's seed) are adopted on listing.
 * - **Multiplexed event pump:** `events()` fans in every adapter's stream into
 *   per-session bounded queues, drained round-robin so a chatty session can't
 *   starve the others. Per-session order is preserved.
 * - **Lifecycle:** `closeSession` kills that one session's subprocess and drops
 *   all of its state; a harness whose event stream dies has its sessions failed
 *   and released; `shutdown` closes everything.
 */
export class HostSessionManager {
  readonly maxSessions: number
  private readonly maxQueued: number
  private readonly log: (msg: string) => void
  private readonly worktrees: WorktreeManager | undefined
  /** Creates in flight: they hold a slot so concurrent creates can't overshoot the limit. */
  private pending = 0

  private readonly adapters = new Map<string, HarnessAdapter>()
  private readonly sessions = new Map<string, Managed>()
  private readonly closed = new Set<string>()

  // ── multiplexer state ──
  private readonly queues = new Map<string, AgentEvent[]>()
  /** Session ids with queued events, in round-robin order. */
  private readonly ready = new Set<string>()
  private readonly dropped = new Map<string, number>()
  /** Sessions of a crashed harness, released once their failure event drains. */
  private readonly pendingRelease = new Set<string>()
  private wake: (() => void) | null = null
  private pumping = false
  private stopping = false

  private readonly changeListeners = new Set<() => void>()
  private readonly closeListeners = new Set<(sessionId: string) => void>()
  private readonly endedListeners = new Set<(ended: SessionEnded) => void>()

  constructor(
    private readonly store: HostStore,
    opts: HostSessionManagerOptions = {},
  ) {
    this.maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS
    this.maxQueued = opts.maxQueuedEventsPerSession ?? DEFAULT_MAX_QUEUED_EVENTS_PER_SESSION
    this.log = opts.log ?? (() => {})
    this.worktrees = opts.worktrees
  }

  /** Register a harness adapter under its id (e.g. "opencode"). */
  register(adapter: HarnessAdapter): void {
    this.adapters.set(adapter.id, adapter)
    if (this.pumping) this.drainAdapter(adapter)
  }

  adapterFor(harnessType: string): HarnessAdapter | undefined {
    return this.adapters.get(harnessType)
  }

  /** Sessions this daemon started and hasn't closed — what `maxSessions` caps. */
  get activeCount(): number {
    let n = 0
    for (const m of this.sessions.values()) if (m.started) n++
    return n
  }

  /** Fires when the session set or any session's status changes. */
  onSessionsChanged(fn: () => void): () => void {
    this.changeListeners.add(fn)
    return () => this.changeListeners.delete(fn)
  }

  /** Fires once per session when it is closed or released. */
  onSessionClosed(fn: (sessionId: string) => void): () => void {
    this.closeListeners.add(fn)
    return () => this.closeListeners.delete(fn)
  }

  /**
   * Fires after a session ended and its worktree (if any) was handled — after
   * `onSessionClosed`, once the harness has let go of the folder.
   */
  onSessionEnded(fn: (ended: SessionEnded) => void): () => void {
    this.endedListeners.add(fn)
    return () => this.endedListeners.delete(fn)
  }

  /** All live sessions across all registered harnesses. */
  async listSessions(): Promise<AgentSession[]> {
    await this.adoptFromAdapters()
    return [...this.sessions.values()].map((m) => this.view(m.session))
  }

  /** The session's worktree diff (#138), or undefined if it has no worktree. */
  worktreeDiff(sessionId: string) {
    return this.worktrees?.diff(sessionId)
  }

  /** Approved projects + installed harnesses, for `projects.snapshot`. */
  async capabilities(): Promise<HostCapabilities> {
    const projects: HostCapabilities["projects"] = []
    for (const p of this.store.listApprovedProjects()) {
      projects.push({
        id: p.id,
        label: p.label,
        ...(this.worktrees ? { worktrees: await this.worktrees.supports(p.absPath) } : {}),
      })
    }
    const harnesses: HostCapabilities["harnesses"] = []
    for (const adapter of this.adapters.values()) {
      if (await adapter.isInstalled()) {
        harnesses.push({ id: adapter.id, displayName: adapter.displayName })
      }
    }
    return { projects, harnesses }
  }

  /**
   * Synchronous lookup of a known session's adapter (undefined if unknown).
   * For callers that can't await — e.g. the approval broker answering a
   * permission for a session that is, by definition, already managed here.
   */
  sessionAdapter(sessionId: string): HarnessAdapter | undefined {
    return this.sessions.get(sessionId)?.adapter
  }

  /**
   * The adapter running `sessionId`. Throws `SessionRejection("unknown_session")`
   * if this host doesn't own it — commands never reach a harness for a session
   * id a client made up.
   */
  async adapterForSession(sessionId: string): Promise<HarnessAdapter> {
    let managed = this.sessions.get(sessionId)
    if (!managed) {
      await this.adoptFromAdapters()
      managed = this.sessions.get(sessionId)
    }
    if (!managed) {
      throw new SessionRejection(
        "unknown_session",
        `session "${sessionId}" is not running on this host`,
        sessionId,
      )
    }
    return managed.adapter
  }

  /**
   * Create a daemon-owned session from a validated request. Throws if the
   * harness isn't installed, the project isn't approved, or the host is at its
   * concurrent-session limit — the guardrails that keep this from becoming an
   * arbitrary-code-execution (or resource-exhaustion) surface.
   */
  async createSession(input: {
    projectId: string
    harnessType: string
    initialPrompt?: string
    worktree?: boolean
  }): Promise<AgentSession> {
    const adapter = this.adapters.get(input.harnessType)
    if (!adapter) {
      throw new SessionRejection(
        "invalid",
        `harness "${input.harnessType}" is not available on this host`,
      )
    }
    if (!(await adapter.isInstalled())) {
      throw new SessionRejection("invalid", `harness "${input.harnessType}" is not installed`)
    }
    const absPath = this.store.resolveProjectPath(input.projectId)
    if (!absPath) {
      throw new SessionRejection(
        "invalid",
        `project "${input.projectId}" is not approved on this host`,
      )
    }

    if (input.worktree && !this.worktrees) {
      throw new SessionRejection("invalid", "this host does not have worktrees enabled")
    }

    if (this.activeCount + this.pending >= this.maxSessions) {
      throw new SessionRejection(
        "limit",
        `this host is at its limit of ${this.maxSessions} concurrent sessions — end one first`,
      )
    }

    // Hold a slot across the awaits below (worktree add, harness start).
    this.pending++
    let session: AgentSession
    try {
      let cwd = absPath
      let worktreeKey: string | undefined
      if (input.worktree && this.worktrees) {
        try {
          const wt = await this.worktrees.create(input.projectId, absPath)
          cwd = wt.cwd
          worktreeKey = wt.record.key
        } catch (err) {
          // Only host-authored messages reach the client; git's stderr may hold paths.
          if (err instanceof WorktreeError) throw new SessionRejection("invalid", err.message)
          this.log(`worktree create failed: ${(err as Error).message}`)
          throw new SessionRejection("invalid", "could not create a worktree for this project")
        }
      }
      try {
        session = await adapter.createSession(cwd)
      } catch (err) {
        if (worktreeKey) await this.worktrees?.discard(worktreeKey).catch(() => {})
        throw err
      }
      if (worktreeKey) this.worktrees?.bind(worktreeKey, session.id)
      this.track(session, adapter, true)
    } finally {
      this.pending--
    }
    if (input.initialPrompt && input.initialPrompt.trim().length > 0) {
      await adapter.sendPrompt(session.id, input.initialPrompt)
    }
    return this.view(session)
  }

  /**
   * End one session: kill its subprocess (via the harness), drop its queued
   * events and state, free its slot. Other sessions are untouched.
   */
  async closeSession(sessionId: string): Promise<SessionEnded> {
    const adapter = await this.adapterForSession(sessionId)
    this.release(sessionId)
    try {
      if (adapter.closeSession) await adapter.closeSession(sessionId)
      else await adapter.abortSession(sessionId)
    } catch (err) {
      this.log(`close ${sessionId}: harness cleanup failed: ${(err as Error).message}`)
    }
    // Only now — the agent has let go of its cwd — tear down the worktree.
    return this.endWorktree(sessionId)
  }

  /**
   * Synchronous last-resort cleanup for `process.on("exit")`: fire every
   * session's close so harnesses SIGTERM their subprocesses before we die —
   * no orphaned agents even on a crash path that skipped `shutdown()`.
   */
  closeAllNow(): void {
    for (const [id, { adapter }] of this.sessions) {
      void adapter.closeSession?.(id).catch(() => {})
    }
  }

  /** Close every session, then stop every harness. Idempotent. */
  async shutdown(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    for (const id of [...this.sessions.keys()]) {
      await this.closeSession(id).catch(() => {})
    }
    for (const adapter of this.adapters.values()) {
      await adapter.stop().catch(() => {})
    }
    this.wake?.()
  }

  /**
   * The multiplexed, session-tagged event stream from ALL harnesses. Single
   * consumer (the relay pump). Per-session order is preserved; sessions are
   * interleaved round-robin. Ends after `shutdown()`.
   */
  events(): AsyncIterable<SessionEvent> {
    if (!this.pumping) {
      this.pumping = true
      for (const adapter of this.adapters.values()) this.drainAdapter(adapter)
    }
    return { [Symbol.asyncIterator]: () => ({ next: () => this.nextEvent() }) }
  }

  /** Events dropped for a session because its queue overflowed (observability). */
  droppedCount(sessionId: string): number {
    return this.dropped.get(sessionId) ?? 0
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /** The wire view of a session: worktree sessions carry branch/base, never a path. */
  private view(session: AgentSession): AgentSession {
    const worktree = this.worktrees?.info(session.id)
    if (!worktree) return { ...session }
    const { projectPath: _hostPath, ...rest } = session
    // Harnesses title a session after its cwd — here the worktree's random
    // folder name — so show the project's label instead.
    const projectId = this.worktrees?.projectOf(session.id)
    const label = this.store.listApprovedProjects().find((p) => p.id === projectId)?.label
    return { ...rest, ...(label ? { title: label } : {}), worktree }
  }

  /** Remove (or keep, if dirty) the session's worktree and announce the end. */
  private async endWorktree(sessionId: string): Promise<SessionEnded> {
    let outcome: WorktreeOutcome | undefined
    try {
      outcome = await this.worktrees?.release(sessionId)
    } catch (err) {
      this.log(`close ${sessionId}: worktree cleanup failed: ${(err as Error).message}`)
    }
    const ended: SessionEnded = { sessionId, ...(outcome ? { worktree: outcome } : {}) }
    for (const fn of this.endedListeners) fn(ended)
    return ended
  }

  private track(session: AgentSession, adapter: HarnessAdapter, started = false): void {
    const existing = this.sessions.get(session.id)
    if (existing) {
      // A create can race the adapter's own listing; the create wins.
      if (started && !existing.started) {
        existing.started = true
        this.emitChanged()
      }
      return
    }
    this.sessions.set(session.id, { session: { ...session }, adapter, started })
    this.emitChanged()
  }

  /** Adopt sessions a harness already knows about (and we haven't closed). */
  private async adoptFromAdapters(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      let listed: AgentSession[]
      try {
        listed = await adapter.listSessions()
      } catch (err) {
        this.log(`${adapter.id}: listSessions failed: ${(err as Error).message}`)
        continue
      }
      for (const s of listed) {
        if (!this.closed.has(s.id) && !this.sessions.has(s.id)) this.track(s, adapter)
      }
    }
  }

  /** Forget a session and everything held for it. */
  private release(sessionId: string): void {
    if (!this.sessions.delete(sessionId)) return
    this.closed.add(sessionId)
    if (this.closed.size > MAX_REMEMBERED_CLOSED) {
      const oldest = this.closed.values().next().value
      if (oldest !== undefined) this.closed.delete(oldest)
    }
    this.queues.delete(sessionId)
    this.ready.delete(sessionId)
    this.dropped.delete(sessionId)
    for (const fn of this.closeListeners) fn(sessionId)
    this.emitChanged()
  }

  private emitChanged(): void {
    for (const fn of this.changeListeners) fn()
  }

  /** Pump one adapter's stream into the per-session queues until it ends. */
  private drainAdapter(adapter: HarnessAdapter): void {
    void (async () => {
      let failure: string | null = null
      try {
        for await (const { sessionId, event } of adapter.events()) {
          this.enqueue(sessionId, event)
        }
      } catch (err) {
        failure = (err as Error).message
      }
      if (this.stopping) return
      // The harness's stream died under us — its sessions can't make progress.
      // Fail them visibly, release their slots, and best-effort kill whatever
      // subprocesses they still hold. Other harnesses keep pumping.
      const reason = failure ?? "event stream ended"
      this.log(`harness ${adapter.id} stopped unexpectedly (${reason}); releasing its sessions`)
      for (const [id, managed] of [...this.sessions]) {
        if (managed.adapter !== adapter) continue
        this.enqueue(id, {
          type: "agent.failed",
          error: `harness ${adapter.id} crashed: ${reason}`,
        })
        // Let the failure event flush before the session's queue is dropped.
        this.releaseAfterFlush(id)
        void (async () => {
          await adapter.closeSession?.(id).catch(() => {})
          await this.endWorktree(id)
        })()
      }
    })()
  }

  private releaseAfterFlush(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (managed) managed.session.status = "error"
    this.pendingRelease.add(sessionId)
    this.wake?.()
  }

  private enqueue(sessionId: string, event: AgentEvent): void {
    if (this.closed.has(sessionId)) return // late events from a closed session
    let q = this.queues.get(sessionId)
    if (!q) {
      q = []
      this.queues.set(sessionId, q)
    }
    q.push(event)
    if (q.length > this.maxQueued) {
      q.shift()
      const n = (this.dropped.get(sessionId) ?? 0) + 1
      this.dropped.set(sessionId, n)
      if (n === 1 || n % 100 === 0) {
        this.log(`session ${sessionId}: event queue full, dropped ${n} oldest event(s)`)
      }
    }
    this.ready.add(sessionId)
    this.updateStatus(sessionId, event)
    this.wake?.()
  }

  private async nextEvent(): Promise<IteratorResult<SessionEvent>> {
    for (;;) {
      // Round-robin: take one event from the session at the head, then move it
      // to the back if it still has more.
      const sessionId = this.ready.values().next().value
      if (sessionId !== undefined) {
        this.ready.delete(sessionId)
        const q = this.queues.get(sessionId)
        const event = q?.shift()
        if (q && q.length > 0) this.ready.add(sessionId)
        else this.maybeReleasePending(sessionId)
        if (event) return { value: { sessionId, event }, done: false }
        continue
      }
      for (const id of [...this.pendingRelease]) this.maybeReleasePending(id)
      if (this.stopping) return { value: undefined, done: true }
      await new Promise<void>((resolve) => {
        this.wake = () => {
          this.wake = null
          resolve()
        }
      })
    }
  }

  private maybeReleasePending(sessionId: string): void {
    if (!this.pendingRelease.has(sessionId)) return
    if ((this.queues.get(sessionId)?.length ?? 0) > 0) return
    this.pendingRelease.delete(sessionId)
    this.release(sessionId)
  }

  /** Keep each session's status current from its events, for the session list. */
  private updateStatus(sessionId: string, event: AgentEvent): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) return
    const next = statusAfter(managed.session.status, event)
    if (next === managed.session.status) return
    managed.session.status = next
    managed.session.updatedAt = Date.now()
    this.emitChanged()
  }
}

function statusAfter(current: AgentSession["status"], event: AgentEvent): AgentSession["status"] {
  switch (event.type) {
    case "agent.waiting":
    case "permission.requested":
      return "waiting"
    case "agent.completed":
      return "idle"
    case "agent.failed":
      return "error"
    case "assistant.delta":
    case "assistant.message":
    case "tool.started":
    case "tool.completed":
    case "terminal.output":
    case "file.changed":
    case "permission.resolved":
      return "running"
    default:
      return current
  }
}
