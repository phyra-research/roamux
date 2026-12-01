import type { HarnessAdapter } from "@openremote/agent-adapters"
import {
  type AgentEvent,
  type ApprovalAction,
  type CheckpointConfig,
  DEFAULT_CHECKPOINTS,
  type RemoteCommand,
  type ResolutionReason,
} from "@openremote/protocol"
import { type Redactor, createRedactor } from "./redact.js"

/**
 * Who may answer approvals / change checkpoints on this host (#140).
 *
 * - `owner`  — linked Ably host. A sender Ably identified must be
 *              `client:{ownerUserId}` (browser) or `mcp:{ownerUserId}` (the
 *              owner's MCP server). An UNidentified sender can only be a
 *              server-side root-key holder (MCP server, platform) — browsers
 *              always carry a token-bound clientId — so it's allowed.
 * - `local`  — WS relay on loopback: only this machine's clients reach it.
 * - `closed` — anywhere other users' clients could reach us with no identity
 *              to check (unlinked Ably pairing channel, off-loopback relay).
 *              Approvals can't be answered remotely; they time out → deny.
 */
export type ApprovalPolicy =
  | { kind: "owner"; ownerUserId: string }
  | { kind: "local" }
  | { kind: "closed"; why: string }

export type AuthResult = { ok: true } | { ok: false; reason: string }

export function authorizeApprover(policy: ApprovalPolicy, senderId?: string): AuthResult {
  switch (policy.kind) {
    case "owner":
      // `client:` is the browser's token-bound id; `mcp:` is the owner's own
      // MCP server (a key holder — a browser token can't claim that id).
      if (
        senderId === undefined ||
        senderId === `client:${policy.ownerUserId}` ||
        senderId === `mcp:${policy.ownerUserId}`
      ) {
        return { ok: true }
      }
      return { ok: false, reason: `sender ${senderId} is not this host's owner` }
    case "local":
      return { ok: true }
    case "closed":
      return { ok: false, reason: policy.why }
  }
}

/** True for ws(s)/http(s) URLs whose host is a loopback address. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "")
    return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host)
  } catch {
    return false
  }
}

/** Pick the approval policy for this host's transport + account link state. */
export function approvalPolicyFor(input: {
  transport: "ws" | "ably"
  relayUrl: string
  linkedUserId?: string | undefined
}): ApprovalPolicy {
  if (input.transport === "ably") {
    return input.linkedUserId
      ? { kind: "owner", ownerUserId: input.linkedUserId }
      : {
          kind: "closed",
          why: "host is not linked to an account (pairing channel is reachable by any signed-in user) — run `roamux login` to approve remotely",
        }
  }
  return isLoopbackUrl(input.relayUrl)
    ? { kind: "local" }
    : {
        kind: "closed",
        why: "relay is not on loopback, so any pairing-token holder could answer — use a linked Ably host to approve remotely",
      }
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000

type Pending = {
  permissionId: string
  timer: ReturnType<typeof setTimeout>
  summary: string
}

type PermissionRespond = Extract<RemoteCommand, { type: "permission.respond" }>

export type ApprovalBrokerOptions = {
  /** Adapter driving a session. #137 swaps this to a per-session lookup. */
  resolveAdapter: (sessionId: string) => HarnessAdapter | undefined
  /** Send an event out on a session (through the same sequencing path as the pump). */
  emit: (sessionId: string, event: AgentEvent) => void
  policy: ApprovalPolicy
  redactor?: Redactor
  defaultTimeoutMs?: number
  now?: () => number
  log?: (msg: string) => void
  /**
   * #141: more text for the same follow-up turn (queued teammate comments).
   * Taken when the run ends, so the agent gets ONE next turn with feedback +
   * comments instead of two racing prompts.
   */
  followUp?: (sessionId: string) => string | undefined
}

/** Cap on remembered resolved ids (used only to swallow adapter duplicates). */
const MAX_CLOSED_IDS = 500

/**
 * Host-side owner of every pending approval, keyed by sessionId (so it works
 * unchanged with many parallel sessions, #137).
 *
 * It sits between the adapter event stream and the wire:
 *   - redacts each `permission.requested` and stamps `expiresAt`;
 *   - enforces who may answer (`ApprovalPolicy`) and that the id is pending
 *     for THAT session;
 *   - auto-denies on timeout and settles everything when a session stops, so a
 *     pending approval can never wedge the host;
 *   - queues corrective feedback and sends it as the agent's next turn once
 *     the current run ends.
 * It emits exactly one `permission.resolved` per approval it tracks.
 */
export class ApprovalBroker {
  private readonly pending = new Map<string, Map<string, Pending>>()
  private readonly checkpoints = new Map<string, CheckpointConfig>()
  private readonly feedback = new Map<string, { text: string; summary: string }>()
  private readonly closedIds = new Set<string>()
  private readonly redactor: Redactor
  private readonly defaultTimeoutMs: number
  private readonly now: () => number
  private readonly log: (msg: string) => void
  private disposed = false

  constructor(private readonly opts: ApprovalBrokerOptions) {
    this.redactor = opts.redactor ?? createRedactor()
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
    this.now = opts.now ?? Date.now
    this.log = opts.log ?? (() => {})
  }

  get policy(): ApprovalPolicy {
    return this.opts.policy
  }

  /** Number of approvals currently pending (all sessions, or one). */
  pendingCount(sessionId?: string): number {
    if (sessionId !== undefined) return this.pending.get(sessionId)?.size ?? 0
    let n = 0
    for (const m of this.pending.values()) n += m.size
    return n
  }

  /** Is this approval still waiting for an answer on this session? */
  isPending(sessionId: string, permissionId: string): boolean {
    return this.pending.get(sessionId)?.has(permissionId) ?? false
  }

  checkpointsFor(sessionId: string): CheckpointConfig {
    return this.checkpoints.get(sessionId) ?? DEFAULT_CHECKPOINTS
  }

  /**
   * Inspect one adapter event on its way out. Returns the event to forward
   * (possibly redacted/enriched) or null to drop it.
   */
  observe(sessionId: string, event: AgentEvent): AgentEvent | null {
    switch (event.type) {
      case "permission.requested":
        return this.track(sessionId, event)
      case "permission.resolved": {
        // We already emitted the authoritative resolution for this id.
        if (this.closedIds.has(event.permissionId)) return null
        // Resolved runtime-side (e.g. answered in a local TUI): stop tracking.
        const p = this.pending.get(sessionId)?.get(event.permissionId)
        if (p) {
          this.untrack(sessionId, event.permissionId)
          this.markClosed(event.permissionId)
        }
        return event
      }
      case "agent.completed":
      case "agent.failed":
        // The run is over: nothing can still be waiting on an answer.
        this.settleSession(sessionId, "session_stopped", { notifyAdapter: false })
        this.flushFeedback(sessionId)
        return event
      default:
        return event
    }
  }

  /** Handle a `permission.respond` from a client. Returns false if rejected. */
  async respond(cmd: PermissionRespond, senderId?: string): Promise<boolean> {
    const auth = authorizeApprover(this.opts.policy, senderId)
    if (!auth.ok) {
      this.log(`reject permission.respond ${cmd.permissionId}: ${auth.reason}`)
      return false
    }
    const p = this.pending.get(cmd.sessionId)?.get(cmd.permissionId)
    if (!p) {
      this.log(`reject permission.respond ${cmd.permissionId}: not pending on ${cmd.sessionId}`)
      return false
    }
    // Defensive: the schema already forbids feedback with "allow".
    const feedback = cmd.response === "deny" ? cmd.feedback : undefined
    this.untrack(cmd.sessionId, cmd.permissionId)
    this.markClosed(cmd.permissionId)
    if (feedback) this.feedback.set(cmd.sessionId, { text: feedback, summary: p.summary })
    this.opts.emit(cmd.sessionId, {
      type: "permission.resolved",
      permissionId: cmd.permissionId,
      response: cmd.response,
      ...(feedback ? { feedback } : {}),
      reason: "user",
    })
    await this.tellAdapter(cmd.sessionId, cmd.permissionId, cmd.response, feedback)
    return true
  }

  /**
   * Set a session's checkpoints. Returns the `checkpoints.updated` event to
   * reply with, or null if the sender isn't allowed to change them.
   */
  setCheckpoints(
    sessionId: string,
    checkpoints: CheckpointConfig,
    senderId?: string,
    opts: { skipAuth?: boolean } = {},
  ): AgentEvent | null {
    if (!opts.skipAuth) {
      const auth = authorizeApprover(this.opts.policy, senderId)
      if (!auth.ok) {
        this.log(`reject checkpoints.set on ${sessionId}: ${auth.reason}`)
        return null
      }
    }
    const adapter = this.opts.resolveAdapter(sessionId)
    const supported = typeof adapter?.setCheckpoints === "function"
    // Stored either way: the timeout is host-enforced for every harness.
    this.checkpoints.set(sessionId, checkpoints)
    if (supported) adapter?.setCheckpoints?.(sessionId, checkpoints)
    return { type: "checkpoints.updated", checkpoints, supported }
  }

  /** The session is stopping (abort): deny + resolve everything pending. */
  clearSession(sessionId: string): void {
    this.feedback.delete(sessionId)
    // The adapter is about to be aborted; no need to answer it first.
    this.settleSession(sessionId, "session_stopped", { notifyAdapter: false })
  }

  /** Host shutdown: settle every pending approval and stop all timers. */
  dispose(): void {
    if (this.disposed) return
    for (const sessionId of [...this.pending.keys()]) {
      this.settleSession(sessionId, "session_stopped", { notifyAdapter: false })
    }
    this.feedback.clear()
    this.disposed = true
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private track(
    sessionId: string,
    event: Extract<AgentEvent, { type: "permission.requested" }>,
  ): AgentEvent | null {
    if (this.disposed) return null
    const action = event.action ? this.redactAction(event.action) : undefined
    const description = this.redactor.text(event.description)
    const timeoutMs = this.checkpointsFor(sessionId).timeoutMs ?? this.defaultTimeoutMs
    const timer = setTimeout(() => void this.expire(sessionId, event.permissionId), timeoutMs)
    let m = this.pending.get(sessionId)
    if (!m) {
      m = new Map()
      this.pending.set(sessionId, m)
    }
    const existing = m.get(event.permissionId)
    if (existing) clearTimeout(existing.timer)
    m.set(event.permissionId, {
      permissionId: event.permissionId,
      timer,
      summary: action ? summarize(action) : description,
    })
    return {
      type: "permission.requested",
      permissionId: event.permissionId,
      description,
      ...(event.tool !== undefined ? { tool: event.tool } : {}),
      ...(event.input !== undefined ? { input: this.redactor.value(event.input) } : {}),
      ...(action ? { action } : {}),
      ...(event.checkpoint ? { checkpoint: event.checkpoint } : {}),
      expiresAt: this.now() + timeoutMs,
    }
  }

  private redactAction(action: ApprovalAction): ApprovalAction {
    const t = this.redactor.text
    switch (action.kind) {
      case "command":
        return { ...action, command: t(action.command) }
      case "file_edit":
        return { ...action, path: t(action.path), diff: t(action.diff) }
      case "plan":
        return { ...action, steps: action.steps.map(t) }
      case "other":
        return { ...action, summary: t(action.summary) }
    }
  }

  private async expire(sessionId: string, permissionId: string): Promise<void> {
    if (!this.pending.get(sessionId)?.has(permissionId)) return
    this.log(`approval ${permissionId} on ${sessionId} timed out → deny`)
    this.resolveAs(sessionId, permissionId, "timeout")
    await this.tellAdapter(sessionId, permissionId, "deny")
  }

  private settleSession(
    sessionId: string,
    reason: ResolutionReason,
    opts: { notifyAdapter: boolean },
  ): void {
    const m = this.pending.get(sessionId)
    if (!m) return
    for (const id of [...m.keys()]) {
      this.resolveAs(sessionId, id, reason)
      if (opts.notifyAdapter) void this.tellAdapter(sessionId, id, "deny")
    }
  }

  private resolveAs(sessionId: string, permissionId: string, reason: ResolutionReason): void {
    this.untrack(sessionId, permissionId)
    this.markClosed(permissionId)
    this.opts.emit(sessionId, {
      type: "permission.resolved",
      permissionId,
      response: "deny",
      reason,
    })
  }

  private untrack(sessionId: string, permissionId: string): void {
    const m = this.pending.get(sessionId)
    const p = m?.get(permissionId)
    if (!m || !p) return
    clearTimeout(p.timer)
    m.delete(permissionId)
    if (m.size === 0) this.pending.delete(sessionId)
  }

  private markClosed(permissionId: string): void {
    this.closedIds.add(permissionId)
    if (this.closedIds.size > MAX_CLOSED_IDS) {
      const oldest = this.closedIds.values().next().value
      if (oldest !== undefined) this.closedIds.delete(oldest)
    }
  }

  private async tellAdapter(
    sessionId: string,
    permissionId: string,
    response: "allow" | "deny",
    feedback?: string,
  ): Promise<void> {
    try {
      await this.opts
        .resolveAdapter(sessionId)
        ?.respondToPermission(sessionId, permissionId, response, feedback)
    } catch (err) {
      this.log(`adapter respondToPermission failed: ${(err as Error).message}`)
    }
  }

  /** Send queued feedback as the next turn — after the run-ending event is out. */
  private flushFeedback(sessionId: string): void {
    const fb = this.feedback.get(sessionId)
    if (!fb && !this.opts.followUp) return
    this.feedback.delete(sessionId)
    setTimeout(() => {
      if (this.disposed) return
      const parts = [
        ...(fb ? [feedbackPrompt(fb.summary, fb.text)] : []),
        ...[this.opts.followUp?.(sessionId)].filter((p): p is string => !!p),
      ]
      if (parts.length === 0) return
      const adapter = this.opts.resolveAdapter(sessionId)
      adapter?.sendPrompt(sessionId, parts.join("\n\n---\n\n")).catch((err: Error) => {
        this.log(`failed to send follow-up to ${sessionId}: ${err.message}`)
      })
    }, 0)
  }
}

/** One-line, already-redacted description of an action for the feedback prompt. */
function summarize(action: ApprovalAction): string {
  switch (action.kind) {
    case "command":
      return `run \`${truncate(action.command, 200)}\``
    case "file_edit":
      return `edit ${action.path}`
    case "plan":
      return "the proposed plan"
    case "other":
      return truncate(action.summary, 200)
  }
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s
}

/** The text the agent receives as its next turn after a feedback response. */
export function feedbackPrompt(summary: string, feedback: string): string {
  return `The user declined your request to ${summary} and replied with this instead:\n\n${feedback}`
}
