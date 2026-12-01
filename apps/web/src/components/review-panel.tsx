"use client"

import { Patch, lineClass } from "@/components/diff-view"
import { Button } from "@/components/ui/button"
import { useSessionMembers } from "@/lib/session-members"
import type { PendingCommand, PendingPermission } from "@/lib/types"
import { useDiff } from "@/lib/use-diff"
import {
  type ChangedFile,
  type CommentAnchor,
  type DiffLineAnchor,
  MAX_COMMENT_CHARS,
  MAX_REVIEW_COMMENTS,
  type PatchLine,
  type ReviewVerdict,
  type SessionComment,
  parsePatchLines,
} from "@openremote/protocol"
import { useEffect, useMemo, useState } from "react"

/** A review comment not yet sent: lives only in this tab until Submit. */
type Draft = { key: string; anchor: CommentAnchor; text: string }

export type ReviewSubmission = {
  verdict: ReviewVerdict
  permissionId?: string
  comments: Array<{ anchor: CommentAnchor; text: string }>
  summary?: string
}

const anchorKey = (a: CommentAnchor): string =>
  a.kind === "diff_line"
    ? `${a.path}|${a.side}|${a.line}`
    : a.kind === "plan_step"
      ? `plan|${a.permissionId}|${a.stepIndex}`
      : "session"

function lineAnchor(file: ChangedFile, l: PatchLine, base?: string): DiffLineAnchor | null {
  if (!file.revision || l.kind === "hunk" || l.kind === "meta") return null
  const side = l.kind === "del" ? "old" : "new"
  const line = side === "old" ? l.oldNo : l.newNo
  if (line === undefined) return null
  return {
    kind: "diff_line",
    path: file.path,
    line,
    side,
    revision: file.revision,
    ...(base ? { base } : {}),
  }
}

/** A diff-line comment written against a diff that has since changed. */
function isOutdated(a: CommentAnchor, files: ChangedFile[]): boolean {
  if (a.kind !== "diff_line") return false
  return files.find((f) => f.path === a.path)?.revision !== a.revision
}

/**
 * The review surface (#143): the agent's plan and the session's diff side by
 * side, inline comments on diff lines and plan steps, and — when an approval
 * is pending — Approve / Deny / Request changes in one step.
 *
 * Comments are drafts until submitted; the whole review goes out as ONE
 * `review.submit`, which the host applies atomically (comments into #141's
 * agent queue, verdict through #140's approval broker). Inline diff comments
 * need a host that stamps diff revisions; on an older host the diff is
 * read-only and the regular approval card is the way to answer.
 */
export function ReviewPanel({
  sessionId,
  permission,
  comments,
  pending,
  onSubmit,
  onRetry,
  onClose,
}: {
  sessionId: string
  permission?: PendingPermission
  comments: SessionComment[]
  /** The in-flight/failed review.submit for this session, if any. */
  pending?: PendingCommand
  onSubmit: (review: ReviewSubmission) => void
  onRetry: (id: string) => void
  onClose: () => void
}) {
  const diff = useDiff(sessionId)
  const people = useSessionMembers()
  const [active, setActive] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [editing, setEditing] = useState<CommentAnchor | null>(null)
  const [summary, setSummary] = useState("")

  // Load the diff once when the panel opens; Refresh re-requests it.
  const { hasLoaded, connected, request } = diff
  useEffect(() => {
    if (!hasLoaded && connected) request()
  }, [hasLoaded, connected, request])

  const files = diff.files
  const file = files.find((f) => f.path === active) ?? files[0]
  const inlineSupported = files.some((f) => f.revision !== undefined)
  const canSubmit = inlineSupported || (diff.hasLoaded && files.length === 0)
  const plan = permission?.action?.kind === "plan" ? permission.action : undefined

  const addDraft = (anchor: CommentAnchor, text: string) => {
    setDrafts((d) => [...d, { key: `${anchorKey(anchor)}#${Date.now()}`, anchor, text }])
    setEditing(null)
  }
  const removeDraft = (key: string) => setDrafts((d) => d.filter((x) => x.key !== key))

  const submit = (verdict: ReviewVerdict) => {
    const text = summary.trim()
    onSubmit({
      verdict,
      ...(permission ? { permissionId: permission.permissionId } : {}),
      comments: drafts.map(({ anchor, text }) => ({ anchor, text })),
      ...(text ? { summary: text } : {}),
    })
    setDrafts([])
    setSummary("")
  }

  const hasContent = drafts.length > 0 || summary.trim().length > 0
  const busy = pending?.status === "pending"
  const full = drafts.length >= MAX_REVIEW_COMMENTS

  const commentsAt = (a: CommentAnchor) => {
    const key = anchorKey(a)
    return {
      posted: comments.filter((c) => anchorKey(c.anchor) === key),
      mine: drafts.filter((d) => anchorKey(d.anchor) === key),
    }
  }

  const thread = (a: CommentAnchor) => {
    const { posted, mine } = commentsAt(a)
    const isEditing = editing !== null && anchorKey(editing) === anchorKey(a)
    if (!posted.length && !mine.length && !isEditing) return null
    return (
      <div className="space-y-1.5 border-y border-paper-line bg-paper-surface px-2 py-2 font-sans">
        {posted.map((c) => (
          <div key={c.id} className="rounded-md border border-paper-line bg-paper px-2 py-1.5">
            <div className="flex flex-wrap items-center gap-1.5 text-caption text-text-muted">
              <span className="font-medium text-text">{people.describeAuthor(c.author)}</span>
              {isOutdated(c.anchor, files) ? (
                <span className="rounded bg-warning/10 px-1.5 text-warning">outdated</span>
              ) : null}
              {c.delivery === "sent" ? <span>· sent to agent</span> : null}
              {c.delivery === "queued" ? <span>· queued for agent</span> : null}
            </div>
            <p className="whitespace-pre-wrap text-body text-text">{c.text}</p>
          </div>
        ))}
        {mine.map((d) => (
          <div
            key={d.key}
            className="flex items-start gap-2 rounded-md border border-dashed border-accent/50 px-2 py-1.5"
          >
            <p className="min-w-0 flex-1 whitespace-pre-wrap text-body text-text">{d.text}</p>
            <span className="text-caption text-accent">draft</span>
            <button
              type="button"
              onClick={() => removeDraft(d.key)}
              className="text-caption text-text-muted underline"
            >
              remove
            </button>
          </div>
        ))}
        {isEditing ? (
          <Composer onAdd={(t) => addDraft(a, t)} onCancel={() => setEditing(null)} />
        ) : null}
      </div>
    )
  }

  return (
    <section
      aria-label="Review"
      className="space-y-3 rounded-2xl border border-accent/40 bg-paper-surface px-3 py-3 sm:px-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-body font-semibold text-text">Review</h2>
        <button
          type="button"
          onClick={onClose}
          className="text-caption text-text-muted underline underline-offset-2"
        >
          Close
        </button>
      </div>

      <div className="grid gap-3 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        {/* ── Plan / pending action ─────────────────────────────────────── */}
        <div className="min-w-0 space-y-2">
          <h3 className="text-caption font-semibold uppercase tracking-wide text-text-muted">
            {plan ? "Plan" : permission ? "Pending action" : "Plan"}
          </h3>
          {plan ? (
            <ol className="space-y-1">
              {plan.steps.map((step, i) => {
                const anchor: CommentAnchor = {
                  kind: "plan_step",
                  permissionId: permission?.permissionId ?? "",
                  stepIndex: i,
                }
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: plan steps are static + ordered
                  <li key={i} className="overflow-hidden rounded-lg border border-paper-line">
                    <div className="flex items-start gap-2 px-2.5 py-2">
                      <span className="font-mono text-caption text-text-muted">{i + 1}.</span>
                      <span className="min-w-0 flex-1 text-body text-text">{step}</span>
                      <button
                        type="button"
                        disabled={full || !canSubmit}
                        onClick={() => setEditing(anchor)}
                        className="shrink-0 text-caption text-accent underline underline-offset-2 disabled:opacity-40"
                      >
                        Comment
                      </button>
                    </div>
                    {thread(anchor)}
                  </li>
                )
              })}
            </ol>
          ) : permission?.action?.kind === "file_edit" ? (
            <div className="overflow-hidden rounded-lg border border-paper-line">
              <p className="px-2.5 py-2 font-mono text-caption text-text">
                Proposed edit · {permission.action.path}
              </p>
              <Patch text={permission.action.diff} />
            </div>
          ) : permission?.action?.kind === "command" ? (
            <p className="rounded-lg border border-paper-line px-2.5 py-2 font-mono text-caption text-text">
              $ {permission.action.command}
            </p>
          ) : permission ? (
            <p className="text-body text-text">{permission.description}</p>
          ) : (
            <p className="text-caption text-text-muted">
              No approval is pending. Your review goes to the agent as its next instruction.
            </p>
          )}
        </div>

        {/* ── Diff, file by file ────────────────────────────────────────── */}
        <div className="min-w-0 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-caption font-semibold uppercase tracking-wide text-text-muted">
              Changes
            </h3>
            <button
              type="button"
              onClick={request}
              disabled={diff.loading || !diff.connected}
              className="text-caption text-text-muted underline underline-offset-2 disabled:opacity-50"
            >
              {diff.loading ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          {diff.branch ? (
            <p className="text-caption text-text-muted">
              <span className="font-mono">{diff.branch}</span> vs{" "}
              <span className="font-mono">{diff.base ?? "its base"}</span>
            </p>
          ) : null}
          {diff.error ? <p className="text-caption text-error">{diff.error}</p> : null}
          {!diff.hasLoaded ? (
            <p className="text-caption text-text-muted">Loading the diff…</p>
          ) : files.length === 0 ? (
            <p className="text-caption text-text-muted">No changes yet.</p>
          ) : (
            <>
              <div className="flex gap-1.5 overflow-x-auto pb-1" role="tablist">
                {files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    role="tab"
                    aria-selected={f.path === file?.path}
                    onClick={() => setActive(f.path)}
                    className={`shrink-0 rounded-full border px-2.5 py-1 font-mono text-caption ${
                      f.path === file?.path
                        ? "border-accent bg-accent/10 text-text"
                        : "border-paper-line text-text-muted"
                    }`}
                  >
                    {f.path}
                    <span className="ml-1.5 text-success">+{f.additions}</span>
                    <span className="ml-1 text-error">−{f.deletions}</span>
                  </button>
                ))}
              </div>
              {file ? (
                <FileDiff
                  file={file}
                  base={diff.base}
                  canComment={inlineSupported && !full}
                  onLine={setEditing}
                  thread={thread}
                />
              ) : null}
              {!inlineSupported ? (
                <p className="text-caption text-text-muted">
                  This host can't take inline review comments yet — update roamux on it.
                </p>
              ) : null}
            </>
          )}
        </div>
      </div>

      {/* ── Submit ──────────────────────────────────────────────────────── */}
      <div className="space-y-2 border-t border-paper-line pt-3">
        <textarea
          value={summary}
          onChange={(e) => setSummary(e.target.value.slice(0, MAX_COMMENT_CHARS))}
          placeholder={
            permission ? "Overall feedback for the agent (optional)" : "Overall note (optional)"
          }
          rows={2}
          className="w-full rounded-lg border border-paper-line bg-paper px-2.5 py-2 text-body text-text placeholder:text-text-muted"
        />
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-auto text-caption text-text-muted">
            {drafts.length} comment{drafts.length === 1 ? "" : "s"}
            {full ? ` (max ${MAX_REVIEW_COMMENTS})` : ""}
          </span>
          {pending?.status === "failed" ? (
            <Button variant="secondary" size="sm" onClick={() => onRetry(pending.id)}>
              Didn't go through · Retry
            </Button>
          ) : null}
          {permission ? (
            <>
              <Button
                variant="danger"
                size="sm"
                disabled={!canSubmit || busy}
                onClick={() => submit("deny")}
              >
                Deny
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!canSubmit || busy || !hasContent}
                onClick={() => submit("request_changes")}
              >
                Request changes
              </Button>
              <Button
                variant="success"
                size="sm"
                disabled={!canSubmit || busy}
                onClick={() => submit("approve")}
              >
                Approve
              </Button>
            </>
          ) : (
            <Button
              variant="primary"
              size="sm"
              disabled={!canSubmit || busy || !hasContent}
              loading={busy}
              onClick={() => submit("request_changes")}
            >
              Send review to agent
            </Button>
          )}
        </div>
      </div>
    </section>
  )
}

/** One file's patch with old/new line numbers; tap a line to comment on it. */
function FileDiff({
  file,
  base,
  canComment,
  onLine,
  thread,
}: {
  file: ChangedFile
  base?: string
  canComment: boolean
  onLine: (anchor: CommentAnchor) => void
  thread: (anchor: CommentAnchor) => React.ReactNode
}) {
  const lines = useMemo(() => parsePatchLines(file.patch), [file.patch])
  if (!file.patch.trim()) {
    return <p className="text-caption text-text-muted">(no textual diff)</p>
  }
  return (
    <div className="overflow-hidden rounded-lg border border-paper-line">
      <div className="overflow-x-auto bg-paper py-1 text-caption leading-relaxed">
        {lines.map((l, i) => {
          if (l.kind === "meta" && /^(---|\+\+\+) /.test(l.text)) return null
          const anchor = lineAnchor(file, l, base)
          const row = (
            <>
              <span className="w-8 shrink-0 select-none pr-1 text-right text-text-muted">
                {l.oldNo ?? ""}
              </span>
              <span className="w-8 shrink-0 select-none pr-2 text-right text-text-muted">
                {l.newNo ?? ""}
              </span>
              <span className={`flex-1 whitespace-pre px-1 ${lineClass(l.text)}`}>
                {l.text || " "}
              </span>
            </>
          )
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: patch lines are static + order-stable
            <div key={i}>
              {anchor && canComment ? (
                <button
                  type="button"
                  onClick={() => onLine(anchor)}
                  title={`Comment on line ${anchor.line}`}
                  className="flex w-full min-w-max text-left font-mono hover:bg-accent/5"
                >
                  {row}
                </button>
              ) : (
                <div className="flex min-w-max font-mono">{row}</div>
              )}
              {anchor ? thread(anchor) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function Composer({ onAdd, onCancel }: { onAdd: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState("")
  const trimmed = text.trim()
  return (
    <div className="space-y-1.5">
      <textarea
        // biome-ignore lint/a11y/noAutofocus: opened by an explicit tap on a line
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value.slice(0, MAX_COMMENT_CHARS))}
        placeholder="Comment for the agent…"
        rows={2}
        className="w-full rounded-md border border-paper-line bg-paper px-2 py-1.5 text-body text-text placeholder:text-text-muted"
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" disabled={!trimmed} onClick={() => onAdd(trimmed)}>
          Add comment
        </Button>
      </div>
    </div>
  )
}
