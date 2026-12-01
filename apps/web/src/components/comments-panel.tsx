"use client"

import { Button } from "@/components/ui/button"
import { useSessionMembers } from "@/lib/session-members"
import type { PendingCommand } from "@/lib/types"
import { type CommentAnchor, MAX_COMMENT_CHARS, type SessionComment } from "@openremote/protocol"
import { useEffect, useState } from "react"

const DELIVERY_LABEL: Record<SessionComment["delivery"], string | null> = {
  none: null,
  queued: "Queued for the agent's next turn",
  sent: "Sent to the agent",
}

function anchorLabel(anchor: CommentAnchor): string | null {
  switch (anchor.kind) {
    case "session":
      return null
    case "plan_step":
      return `Plan step ${anchor.stepIndex + 1}`
    case "diff_line":
      return `${anchor.path}:${anchor.line}`
  }
}

function time(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

/**
 * Session comments (#141). Collapsible, like the Checkpoints control. A
 * comment can optionally go to the agent: the host queues it and folds it into
 * the agent's next turn once the current run ends.
 *
 * An older host ignores comment commands, so if the host has never answered a
 * collab message the panel says comments aren't supported.
 */
export function CommentsPanel({
  sessionId,
  comments,
  supported,
  pending,
  anchor,
  onClearAnchor,
  open,
  onOpenChange,
  onPost,
  onRetry,
}: {
  sessionId: string
  comments: SessionComment[]
  /** True once the host has answered any collab message for this session. */
  supported: boolean
  /** The latest comment.post for this session (#111 tracking). */
  pending?: PendingCommand
  /** Set when commenting on a plan step. */
  anchor?: CommentAnchor
  onClearAnchor: () => void
  open: boolean
  onOpenChange: (open: boolean) => void
  onPost: (text: string, toAgent: boolean) => void
  onRetry: (id: string) => void
}) {
  const people = useSessionMembers()
  const [text, setText] = useState("")
  const [toAgent, setToAgent] = useState(true)
  // Give the host a few seconds to answer comments.list before calling it unsupported.
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), 5_000)
    return () => clearTimeout(t)
  }, [])

  const canComment = people.canComment(sessionId)
  const tooLong = text.trim().length > MAX_COMMENT_CHARS
  const busy = pending?.status === "pending"
  const unsupported = !supported && (waited || pending?.status === "failed")
  const queued = comments.filter((c) => c.delivery === "queued").length

  const post = () => {
    const t = text.trim()
    if (!t || tooLong) return
    onPost(t, toAgent)
    setText("")
  }

  return (
    <section className="rounded-xl border border-paper-line bg-paper-surface">
      <button
        type="button"
        onClick={() => onOpenChange(!open)}
        className="flex w-full items-center justify-between px-3 py-2 text-left text-body text-text"
      >
        <span>Comments</span>
        <span className="text-caption text-text-muted">
          {comments.length > 0 ? `${comments.length}` : "none"}
          {queued > 0 ? ` · ${queued} queued` : ""} {open ? "▾" : "▸"}
        </span>
      </button>
      {open ? (
        <div className="space-y-3 border-t border-paper-line px-3 py-2">
          {comments.length > 0 ? (
            <ul className="max-h-64 space-y-2 overflow-y-auto">
              {comments.map((c) => (
                <li key={c.id} className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-x-2 text-caption text-text-muted">
                    <span className="font-semibold text-text">
                      {people.describeAuthor(c.author)}
                    </span>
                    <span>{time(c.createdAt)}</span>
                    {anchorLabel(c.anchor) ? (
                      <span className="rounded bg-paper px-1.5">{anchorLabel(c.anchor)}</span>
                    ) : null}
                  </div>
                  <p className="whitespace-pre-wrap break-words text-body text-text">{c.text}</p>
                  {DELIVERY_LABEL[c.delivery] ? (
                    <p className="text-caption text-text-muted">→ {DELIVERY_LABEL[c.delivery]}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-caption text-text-muted">
              No comments yet. Everyone on this session sees them.
            </p>
          )}

          {unsupported ? (
            <p className="text-caption text-text-muted">This host doesn't support comments yet.</p>
          ) : canComment ? (
            <div className="space-y-2">
              {anchor && anchorLabel(anchor) ? (
                <div className="flex items-center gap-2 text-caption text-text-muted">
                  On {anchorLabel(anchor)}
                  <button type="button" className="underline" onClick={onClearAnchor}>
                    clear
                  </button>
                </div>
              ) : null}
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    post()
                  }
                }}
                rows={2}
                placeholder="Add a comment…"
                aria-label="Comment"
                className="w-full resize-none rounded-lg border border-paper-line bg-paper px-3 py-2 text-body text-text outline-none focus:border-accent"
              />
              <div className="flex items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-caption text-text">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-accent"
                    checked={toAgent}
                    onChange={(e) => setToAgent(e.target.checked)}
                  />
                  Also send to the agent
                </label>
                <span
                  className={tooLong ? "text-caption text-error" : "text-caption text-text-muted"}
                >
                  {text.trim().length}/{MAX_COMMENT_CHARS}
                </span>
              </div>
              <div className="flex items-center justify-end gap-2">
                {pending?.status === "failed" ? (
                  <>
                    <span className="text-caption text-error">Comment didn’t go through</span>
                    <Button variant="secondary" size="sm" onClick={() => onRetry(pending.id)}>
                      Retry
                    </Button>
                  </>
                ) : null}
                <Button
                  variant="primary"
                  size="sm"
                  onClick={post}
                  disabled={!text.trim() || tooLong}
                  loading={busy}
                >
                  Comment
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
