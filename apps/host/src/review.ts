import { createHash } from "node:crypto"
import {
  type AgentEvent,
  type ChangedFile,
  type DiffLineAnchor,
  type RemoteCommand,
  type ReviewComment,
  findPatchLine,
  parsePatchLines,
} from "@openremote/protocol"
import type { ApprovalBroker } from "./approval-broker.js"
import type { AnchorContext, CollabHub } from "./collab-hub.js"
import { SessionRejection } from "./host-session-manager.js"
import type { Redactor } from "./redact.js"

/**
 * Review workflow (#143): the agent's plan and diff reviewed together, inline
 * comments routed back as its next turn, and the verdict on a pending
 * approval — one step.
 *
 * Deliberately thin: comments go through #141's CollabHub (same history,
 * redaction, agent queue) and the verdict through #140's ApprovalBroker (same
 * auth, same feedback → next-turn path). The only state added here is the
 * last diff served per session, so diff-line anchors can be checked for
 * staleness and quoted back to the agent.
 */

type ReviewSubmit = Extract<RemoteCommand, { type: "review.submit" }>

/** Lines quoted on each side of the commented line, and a hard cap on the quote. */
const CONTEXT_LINES = 2
const MAX_EXCERPT_CHARS = 600
/** Used as #140 feedback when "request changes" comes without a summary. */
export const DEFAULT_CHANGES_FEEDBACK =
  "Changes requested in review — see the inline comments below."

/** Content hash of one file's diff: what a diff-line anchor is pinned to. */
export function fileRevision(file: Pick<ChangedFile, "path" | "patch">): string {
  return createHash("sha256")
    .update(file.path)
    .update("\0")
    .update(file.patch)
    .digest("hex")
    .slice(0, 16)
}

/**
 * Where an anchor stands against the last diff this host served: stale if
 * the file's revision moved on (or the file/line is gone, or the host has no
 * diff for the session), else the redacted lines around it.
 */
export function diffLineContext(
  files: ChangedFile[] | undefined,
  anchor: DiffLineAnchor,
  redact: (s: string) => string,
): AnchorContext {
  const file = files?.find((f) => f.path === anchor.path)
  if (!file || (file.revision ?? fileRevision(file)) !== anchor.revision) return { stale: true }
  const lines = parsePatchLines(file.patch)
  const at = findPatchLine(lines, anchor.side, anchor.line)
  if (at < 0) return { stale: true }
  const quoted: string[] = []
  for (let i = Math.max(0, at - CONTEXT_LINES); i <= at + CONTEXT_LINES && i < lines.length; i++) {
    const l = lines[i]
    if (!l || l.kind === "hunk" || l.kind === "meta") continue
    quoted.push(`${i === at ? "→" : " "} ${l.text}`)
  }
  let excerpt = redact(quoted.join("\n"))
  if (excerpt.length > MAX_EXCERPT_CHARS) excerpt = `${excerpt.slice(0, MAX_EXCERPT_CHARS)}…`
  return { stale: false, excerpt }
}

export type ReviewCoordinatorOptions = {
  collab: CollabHub
  approvals: ApprovalBroker
  redactor: Redactor
  log?: (msg: string) => void
}

export class ReviewCoordinator {
  private readonly diffs = new Map<string, ChangedFile[]>()
  private readonly log: (msg: string) => void

  constructor(private readonly opts: ReviewCoordinatorOptions) {
    this.log = opts.log ?? (() => {})
  }

  /** Stamp revisions on a diff about to be served, and remember it. */
  rememberDiff(sessionId: string, files: ChangedFile[]): ChangedFile[] {
    const stamped = files.map((f) => ({ ...f, revision: fileRevision(f) }))
    this.diffs.set(sessionId, stamped)
    return stamped
  }

  /** For the hub: resolve a diff-line anchor at the moment it's posted. */
  contextFor(sessionId: string, anchor: DiffLineAnchor): AnchorContext {
    return diffLineContext(this.diffs.get(sessionId), anchor, this.opts.redactor.text)
  }

  forget(sessionId: string): void {
    this.diffs.delete(sessionId)
  }

  /**
   * Apply one review. Order matters for atomicity: authorize, check the
   * approval is still pending, check the batch fits — and only then post the
   * comments and answer the approval. A rejected sender gets no events and no
   * effect; an authorized sender whose review can't apply gets a
   * `SessionRejection` (→ `command.rejected`) and nothing is half-done.
   */
  async submit(
    cmd: ReviewSubmit,
    senderId: string | undefined,
    commandId: string,
  ): Promise<AgentEvent[]> {
    const { collab, approvals } = this.opts
    const auth = collab.authorizeSender(cmd.sessionId, senderId)
    if (!auth.ok) {
      this.log(`reject review.submit on ${cmd.sessionId}: ${auth.reason}`)
      return []
    }
    if (cmd.permissionId !== undefined && !approvals.isPending(cmd.sessionId, cmd.permissionId)) {
      throw new SessionRejection("invalid", "That approval is no longer pending.", cmd.sessionId)
    }

    // With an approval to answer, the summary is #140 feedback; without one,
    // it rides along as a session comment so the agent still reads it.
    const comments: ReviewComment[] =
      cmd.permissionId === undefined && cmd.summary
        ? [{ anchor: { kind: "session" }, text: cmd.summary }, ...cmd.comments]
        : cmd.comments
    const posted = collab.postReview(
      { sessionId: cmd.sessionId, viewerId: cmd.viewerId, comments, label: cmd.label },
      senderId,
      commandId,
    )
    if (!posted.ok) throw new SessionRejection("invalid", posted.reason, cmd.sessionId)

    if (cmd.permissionId !== undefined) {
      const changes = cmd.verdict === "request_changes"
      const response = cmd.verdict === "approve" ? "allow" : "deny"
      const feedback = changes
        ? this.opts.redactor.text(cmd.summary ?? DEFAULT_CHANGES_FEEDBACK)
        : undefined
      // Denying ends the run; the broker then sends feedback + these queued
      // comments as ONE next turn. Approving lets the run continue; the
      // comments follow as the turn after it.
      await approvals.respond(
        {
          type: "permission.respond",
          sessionId: cmd.sessionId,
          permissionId: cmd.permissionId,
          response,
          ...(feedback ? { feedback } : {}),
        },
        senderId,
      )
    }
    collab.flushIfIdle(cmd.sessionId)

    collab.emit(cmd.sessionId, {
      type: "review.submitted",
      reviewId: `r_${commandId}`,
      verdict: cmd.verdict,
      ...(cmd.permissionId !== undefined ? { permissionId: cmd.permissionId } : {}),
      author: posted.author,
      commentIds: posted.comments.map((c) => c.id),
      ...(cmd.summary ? { summary: this.opts.redactor.text(cmd.summary) } : {}),
    })
    return []
  }
}
