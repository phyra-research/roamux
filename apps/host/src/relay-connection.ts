import {
  ClientToRelayEnvelopeSchema,
  type HostInfo,
  type HostToRelay,
  type Transport,
  WebSocketTransport,
  createEnvelope,
  parseWith,
  serialize,
} from "@openremote/protocol"
import { handleCommand } from "./command-handler.js"
import {
  type HostSessionManager,
  type SessionEnded,
  SessionRejection,
} from "./host-session-manager.js"
import { IdempotencyCache } from "./idempotency-cache.js"
import { RunTracker } from "./run-tracker.js"
import type { HostStore } from "./store.js"

export type RelayConnectionOptions = {
  relayUrl: string
  manager: HostSessionManager
  store: HostStore
  deviceId: string
  pairingToken: string
  hostInfo: () => HostInfo
  log?: (msg: string) => void
  /**
   * Transport factory. Defaults to a WebSocketTransport dialing the relay's
   * `/host` endpoint. Injectable so tests can drive a fake transport, and so a
   * future AblyTransport slots in without touching this class.
   */
  createTransport?: (url: string) => Transport
  /** Coalescing window for live session-list pushes (ms). Tests shorten it. */
  snapshotDebounceMs?: number
}

/**
 * Owns the outbound connection to the relay (via a Transport), the reconnect
 * loop, and the two pumps: adapter events → relay (with sequence numbers) and
 * relay commands → adapter. The host ALWAYS dials out; the relay never dials
 * the host.
 */
export class RelayConnection {
  private readonly transport: Transport
  private closed = false
  private eventPumpStarted = false
  private readonly runTracker = new RunTracker()
  private readonly idempotency = new IdempotencyCache()
  private readonly log: (msg: string) => void
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null
  private readonly unsubscribe: Array<() => void> = []

  constructor(private readonly opts: RelayConnectionOptions) {
    this.log = opts.log ?? (() => {})
    // Push the session list (and host load) whenever a session starts, ends,
    // or changes status, so every client's list stays live (#137).
    this.unsubscribe.push(
      opts.manager.onSessionsChanged(() => this.scheduleSnapshot()),
      opts.manager.onSessionClosed((id) => this.runTracker.forget(id)),
      opts.manager.onSessionEnded((ended) => this.send(sessionClosedMessage(ended))),
    )
    const url = `${this.opts.relayUrl.replace(/\/$/, "")}/host`
    this.transport = (opts.createTransport ?? ((u) => new WebSocketTransport({ url: u })))(url)

    this.transport.onOpen(() => {
      this.log("connected to relay")
      this.sendHello()
      void this.sendSnapshot()
    })
    this.transport.onMessage((raw) => void this.onCommandFrame(raw))
    this.transport.onClose(() => {
      if (this.closed) return
      this.log("relay connection closed; reconnecting")
    })
  }

  start(): void {
    this.log("connecting to relay …")
    this.transport.connect()
    this.startEventPump()
  }

  stop(): void {
    this.closed = true
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer)
    for (const off of this.unsubscribe) off()
    this.transport.close()
  }

  private scheduleSnapshot(): void {
    if (this.closed || this.snapshotTimer) return
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null
      if (this.closed) return
      this.send({ kind: "host.state", info: this.opts.hostInfo() })
      void this.sendSnapshot()
    }, this.opts.snapshotDebounceMs ?? 150)
  }

  private send(
    message: HostToRelay,
    parts: { sessionId?: string; sequence?: number; runId?: string } = {},
  ): void {
    if (!this.transport.isOpen) return
    const env = createEnvelope(message, {
      deviceId: this.opts.deviceId,
      ...(parts.sessionId !== undefined ? { sessionId: parts.sessionId } : {}),
      ...(parts.sequence !== undefined ? { sequence: parts.sequence } : {}),
      ...(parts.runId !== undefined ? { runId: parts.runId } : {}),
    })
    this.transport.send(serialize(env))
  }

  private sendHello(): void {
    this.send({ kind: "host.hello", token: this.opts.pairingToken, info: this.opts.hostInfo() })
  }

  private async sendSnapshot(): Promise<void> {
    try {
      const sessions = await this.opts.manager.listSessions()
      this.send({ kind: "sessions.snapshot", sessions })
    } catch (err) {
      this.log(`failed to list sessions: ${(err as Error).message}`)
    }
  }

  private async onCommandFrame(raw: string): Promise<void> {
    const parsed = parseWith(ClientToRelayEnvelopeSchema, raw)
    if (!parsed.ok) {
      this.log(`drop bad command frame: ${parsed.error}`)
      return
    }
    const msg = parsed.value.message

    // Over a relay (WS) the relay handles pairing and the host never sees
    // client.hello. Over Ably (no relay), host + client share one channel, so a
    // client announcing itself is our cue to (re)broadcast host state + the
    // session snapshot — that's how a late-joining client gets caught up.
    if (msg.kind === "client.hello") {
      this.send({ kind: "host.state", info: this.opts.hostInfo() })
      void this.sendSnapshot()
      return
    }

    if (msg.kind !== "command") return

    // Idempotency: a redelivered command (same messageId) must not run twice.
    // Permission responses are naturally idempotent at the adapter too, but this
    // guards every command uniformly (Beta §5.5).
    if (!this.idempotency.markProcessed(parsed.value.messageId)) {
      this.log(`skip duplicate command ${msg.command.type} (${parsed.value.messageId})`)
      return
    }

    try {
      const replies = await handleCommand(this.opts.manager, msg.command)
      // Session-scoped commands (e.g. diff.request) reply with an `event` message;
      // the client routes events by the envelope's sessionId, so carry it over.
      const sessionId = "sessionId" in msg.command ? msg.command.sessionId : undefined
      for (const reply of replies) {
        this.send(reply, reply.kind === "event" && sessionId ? { sessionId } : {})
      }
    } catch (err) {
      this.log(`command ${msg.command.type} failed: ${(err as Error).message}`)
      // Host-authored refusals (limit, unknown session, unapproved project) go
      // back to the client; anything else stays in the host log only.
      if (err instanceof SessionRejection) {
        const sessionId =
          err.sessionId ?? ("sessionId" in msg.command ? msg.command.sessionId : undefined)
        this.send({
          kind: "command.rejected",
          command: msg.command.type,
          reason: err.reason,
          message: err.message,
          ...(sessionId !== undefined ? { sessionId } : {}),
        })
      }
    }
  }

  /**
   * Drain the manager's multiplexed event stream (every session, every harness)
   * forever. Each incoming event is run through
   * the RunTracker (which synthesizes run.started/run.completed/run.failed around
   * it — the session/run split, #9), then every resulting event is tagged with a
   * monotonically increasing per-session sequence number and its runId, and
   * forwarded. Started once; survives reconnects (events dropped while the socket
   * is down, which M3 resume will fix).
   */
  private startEventPump(): void {
    if (this.eventPumpStarted) return
    this.eventPumpStarted = true
    void (async () => {
      for await (const { sessionId, event } of this.opts.manager.events()) {
        if (this.closed) break
        for (const { event: outEvent, runId } of this.runTracker.annotate(sessionId, event)) {
          const sequence = this.opts.store.nextSequence(sessionId)
          this.send({ kind: "event", event: outEvent }, { sessionId, sequence, runId })
        }
      }
    })()
  }
}

/** `session.closed` for clients: what became of the session's worktree (#138). */
export function sessionClosedMessage(ended: SessionEnded): HostToRelay {
  const wt = ended.worktree
  if (!wt) return { kind: "session.closed", sessionId: ended.sessionId, message: "Session ended." }
  return {
    kind: "session.closed",
    sessionId: ended.sessionId,
    branch: wt.branch,
    worktree: wt.worktree,
    uncommittedFiles: wt.uncommittedFiles,
    message:
      wt.worktree === "removed"
        ? `Session ended. Its worktree was removed; branch ${wt.branch} is kept.`
        : `Session ended. Its worktree was kept because it has uncommitted changes${
            wt.uncommittedFiles ? ` (${wt.uncommittedFiles} file(s))` : ""
          } — commit them on branch ${wt.branch} or discard them by hand.`,
  }
}
