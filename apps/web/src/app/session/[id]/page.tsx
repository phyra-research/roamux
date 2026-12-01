"use client"

import { AppHeader } from "@/components/app-header"
import { CheckpointsControl } from "@/components/checkpoints-control"
import { CommentsPanel } from "@/components/comments-panel"
import { DiffView } from "@/components/diff-view"
import { EventLine } from "@/components/event-line"
import { PermissionCard } from "@/components/permission-card"
import { PresenceBar } from "@/components/presence-bar"
import { ReviewPanel } from "@/components/review-panel"
import { StatusStrip, deriveStatusStrip } from "@/components/status-strip"
import { ToolCallCard, groupTimelineEntries } from "@/components/tool-call"
import { StreamingBox, type Turn, TurnBlock, groupIntoTurns } from "@/components/turn"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import type { TeammatePrompt } from "@/lib/collab-state"
import { useRelay } from "@/lib/relay-provider"
import { SessionMembersRoot, useSessionMembers } from "@/lib/session-members"
import type { PendingCommand, PendingCommandKind } from "@/lib/types"
import type { CommentAnchor } from "@openremote/protocol"
import { useRouter } from "next/navigation"
import { use, useEffect, useMemo, useRef, useState } from "react"

const SUGGESTED_PROMPT = "Read README.md and tell me what this project does"
/** #141: presence heartbeat; the host expires a viewer after ~45s of silence. */
const PRESENCE_HEARTBEAT_MS = 20_000

/** Ordered feed row: a real turn, or a locally-echoed pending prompt (#111)
 * interleaved by timestamp so a new send lands in the right spot relative to
 * older turns instead of always pinning to the bottom. */
type FeedRow =
  | { kind: "turn"; at: number; turn: Turn }
  | { kind: "echo"; at: number; pending: PendingCommand }
  | { kind: "teammate"; at: number; prompt: TeammatePrompt }

function turnStartTime(turn: Turn): number {
  const first = turn.items[0]
  if (!first) return 0
  return first.kind === "line" ? first.entry.at : (first.group.startedAt ?? 0)
}

/** The most recently created pending command of `kind` for this session, if any. */
function latestPending(
  pendingCommands: Record<string, PendingCommand>,
  sessionId: string,
  kind: PendingCommandKind,
): PendingCommand | undefined {
  let latest: PendingCommand | undefined
  for (const cmd of Object.values(pendingCommands)) {
    if (cmd.sessionId !== sessionId || cmd.kind !== kind) continue
    if (!latest || cmd.createdAt > latest.createdAt) latest = cmd
  }
  return latest
}

export default function SessionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)
  return (
    <SessionMembersRoot>
      <SessionView sessionId={decodeURIComponent(id)} />
    </SessionMembersRoot>
  )
}

function SessionView({ sessionId }: { sessionId: string }) {
  const { state, sendCommand, sendCommandOptimistic, retryCommand, viewerId } = useRelay()
  const people = useSessionMembers()
  const router = useRouter()
  const [text, setText] = useState("")
  const [composerFocused, setComposerFocused] = useState(false)
  const [commentsOpen, setCommentsOpen] = useState(false)
  const [commentAnchor, setCommentAnchor] = useState<CommentAnchor | undefined>()
  const [reviewOpen, setReviewOpen] = useState(false)
  const streamEndRef = useRef<HTMLDivElement>(null)

  const session = state.sessions.find((s) => s.id === sessionId)
  const timeline = state.timelines[sessionId] ?? []
  const streaming = state.streaming[sessionId] ?? ""
  const permission = state.permissions[sessionId]
  const isRunning = session?.status === "running" || streaming.length > 0
  const items = useMemo(() => groupTimelineEntries(timeline, isRunning), [timeline, isRunning])
  const turns = useMemo(() => groupIntoTurns(items), [items])
  const lastTurnOpen = turns.length > 0 && (turns[turns.length - 1]?.open ?? false)
  const statusState = useMemo(
    () => deriveStatusStrip(timeline, items, turns, isRunning),
    [timeline, items, turns, isRunning],
  )
  // Distinguishes "still connecting/haven't heard about this session yet" from
  // a genuinely empty timeline — otherwise a slow connection briefly shows
  // "No activity yet" before the session data has even arrived.
  const isLoadingSession = state.status !== "connected" || !session

  // Optimistic command tracking (#111) — derived straight from relay state
  // each render rather than local refs, so a second send/permission before
  // the first resolves can never point a button at a stale id.
  const pendingPrompts = useMemo(
    () =>
      Object.values(state.pendingCommands).filter(
        (p) => p.sessionId === sessionId && p.kind === "prompt",
      ),
    [state.pendingCommands, sessionId],
  )
  const sendPending = pendingPrompts.reduce<PendingCommand | undefined>(
    (latest, p) => (!latest || p.createdAt > latest.createdAt ? p : latest),
    undefined,
  )
  const abortPending = latestPending(state.pendingCommands, sessionId, "abort")
  const checkpointsPending = latestPending(state.pendingCommands, sessionId, "checkpoints")
  const permissionPending = permission
    ? Object.values(state.pendingCommands).find(
        (p) =>
          p.kind === "permission" &&
          p.sessionId === sessionId &&
          p.command.type === "permission.respond" &&
          p.command.permissionId === permission.permissionId,
      )
    : undefined

  const teammatePrompts = state.teammatePrompts[sessionId]
  const feedRows = useMemo<FeedRow[]>(() => {
    const rows: FeedRow[] = turns.map((turn) => ({ kind: "turn", at: turnStartTime(turn), turn }))
    for (const p of pendingPrompts) rows.push({ kind: "echo", at: p.createdAt, pending: p })
    for (const p of teammatePrompts ?? []) rows.push({ kind: "teammate", at: p.at, prompt: p })
    return rows.sort((a, b) => a.at - b.at)
  }, [turns, pendingPrompts, teammatePrompts])
  const commentPending = latestPending(state.pendingCommands, sessionId, "comment")
  const reviewPending = latestPending(state.pendingCommands, sessionId, "review")

  // #143: a plan or file-write approval is exactly what the review view is
  // for — open it when one arrives (once per approval; Close sticks).
  const reviewableId =
    permission?.action?.kind === "plan" || permission?.action?.kind === "file_edit"
      ? permission.permissionId
      : undefined
  useEffect(() => {
    if (reviewableId) setReviewOpen(true)
  }, [reviewableId])

  // ── #141 presence: heartbeat while this tab is on the session ─────────────
  const connected = state.status === "connected"
  const steering = composerFocused || text.trim().length > 0
  const label = people.selfLabel()
  useEffect(() => {
    if (!connected || !viewerId) return
    const beat = () => {
      if (document.visibilityState === "hidden") return
      sendCommand({
        type: "presence.update",
        sessionId,
        viewerId,
        state: steering ? "steering" : "viewing",
        label,
      })
    }
    beat()
    const timer = setInterval(beat, PRESENCE_HEARTBEAT_MS)
    // Coming back to the tab re-announces right away (hiding sends a leave).
    document.addEventListener("visibilitychange", beat)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", beat)
    }
  }, [connected, viewerId, sessionId, steering, label, sendCommand])
  useEffect(() => {
    if (!connected || !viewerId) return
    const leave = () => sendCommand({ type: "presence.leave", sessionId, viewerId })
    const onVisibility = () => {
      if (document.visibilityState === "hidden") leave()
    }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", leave)
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", leave)
      leave()
    }
  }, [connected, viewerId, sessionId, sendCommand])
  // Catch up on comments (+ presence) for this session.
  useEffect(() => {
    if (connected) sendCommand({ type: "comments.list", sessionId })
  }, [connected, sessionId, sendCommand])

  // Ask the host for a fresh session list on mount (covers deep links).
  useEffect(() => {
    if (state.status === "connected") sendCommand({ type: "sessions.list" })
  }, [state.status, sendCommand])

  // Auto-scroll to the latest activity.
  const permissionId = permission?.permissionId
  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [timeline.length, streaming, permissionId, pendingPrompts.length])

  const send = () => {
    const t = text.trim()
    if (!t) return
    sendCommandOptimistic(
      { type: "prompt.send", sessionId, text: t, ...(viewerId ? { viewerId } : {}) },
      { kind: "prompt", text: t },
    )
    setText("")
  }

  const abort = () => {
    sendCommandOptimistic({ type: "session.abort", sessionId }, { kind: "abort" })
  }

  return (
    <>
      <AppHeader back={{ href: "/", label: "Back to machines" }} />

      <div className="border-b border-paper-line px-4 py-3">
        <div className="text-title font-semibold text-text">{session?.title ?? sessionId}</div>
        <div className="text-caption text-text-muted">{session?.model ?? "agent"}</div>
      </div>

      <PresenceBar members={state.presence[sessionId]} myViewerId={viewerId} />

      <StatusStrip state={statusState} model={session?.model} streaming={streaming.length > 0} />

      <main className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        <DiffView sessionId={sessionId} />
        {reviewOpen ? (
          <ReviewPanel
            sessionId={sessionId}
            permission={permission}
            comments={state.comments[sessionId] ?? []}
            pending={reviewPending}
            onRetry={retryCommand}
            onClose={() => setReviewOpen(false)}
            onSubmit={(review) =>
              sendCommandOptimistic(
                { type: "review.submit", sessionId, viewerId, label, ...review },
                { kind: "review" },
              )
            }
          />
        ) : (
          <Button variant="secondary" size="sm" onClick={() => setReviewOpen(true)}>
            Review plan &amp; changes
          </Button>
        )}
        <CheckpointsControl
          current={state.checkpoints[sessionId]}
          pending={checkpointsPending}
          onChange={(checkpoints) =>
            sendCommandOptimistic(
              { type: "checkpoints.set", sessionId, checkpoints },
              { kind: "checkpoints" },
            )
          }
        />
        <CommentsPanel
          sessionId={sessionId}
          comments={state.comments[sessionId] ?? []}
          supported={state.collabSupported[sessionId] === true}
          pending={commentPending}
          anchor={commentAnchor}
          onClearAnchor={() => setCommentAnchor(undefined)}
          open={commentsOpen}
          onOpenChange={setCommentsOpen}
          onRetry={retryCommand}
          onPost={(body, toAgent) => {
            sendCommandOptimistic(
              {
                type: "comment.post",
                sessionId,
                viewerId,
                text: body,
                toAgent,
                label,
                ...(commentAnchor ? { anchor: commentAnchor } : {}),
              },
              { kind: "comment" },
            )
            setCommentAnchor(undefined)
          }}
        />

        {isLoadingSession ? (
          <div className="space-y-3">
            <Skeleton className="h-16 w-full rounded-2xl" />
            <Skeleton className="ml-4 h-24 w-3/4 rounded-2xl" />
            <Skeleton className="h-16 w-full rounded-2xl" />
          </div>
        ) : timeline.length === 0 && !streaming && !permission && pendingPrompts.length === 0 ? (
          <div className="space-y-3 py-10 text-center">
            <p className="text-body text-text-muted">No activity yet.</p>
            <Button variant="primary" size="sm" onClick={() => setText(SUGGESTED_PROMPT)}>
              Try: “{SUGGESTED_PROMPT}”
            </Button>
          </div>
        ) : null}

        {isLoadingSession ? null : (
          <>
            {feedRows.map((row) =>
              row.kind === "echo" ? (
                <PromptEcho key={row.pending.id} pending={row.pending} onRetry={retryCommand} />
              ) : row.kind === "teammate" ? (
                <TeammatePromptLine
                  key={row.prompt.commandId}
                  prompt={row.prompt}
                  author={people.describeAuthor(row.prompt.author)}
                />
              ) : (
                <TurnBlock key={row.turn.key}>
                  {row.turn.items.map((item) =>
                    item.kind === "tool-call" ? (
                      <ToolCallCard key={item.group.key} group={item.group} />
                    ) : (
                      <EventLine key={item.entry.key} event={item.entry.event} />
                    ),
                  )}
                  {row.turn.open && streaming ? (
                    <StreamingBox model={session?.model} text={streaming} />
                  ) : null}
                </TurnBlock>
              ),
            )}

            {streaming && !lastTurnOpen ? (
              <TurnBlock>
                <StreamingBox model={session?.model} text={streaming} />
              </TurnBlock>
            ) : null}

            {permission ? (
              <PermissionCard
                permission={permission}
                pending={permissionPending}
                onRetry={retryCommand}
                onCommentStep={(stepIndex) => {
                  setCommentAnchor({
                    kind: "plan_step",
                    permissionId: permission.permissionId,
                    stepIndex,
                  })
                  setCommentsOpen(true)
                }}
                onRespond={(response, feedback) =>
                  sendCommandOptimistic(
                    {
                      type: "permission.respond",
                      sessionId,
                      permissionId: permission.permissionId,
                      response,
                      // #140: feedback rides on a deny; old hosts just deny.
                      ...(feedback ? { feedback } : {}),
                    },
                    { kind: "permission" },
                  )
                }
              />
            ) : null}
          </>
        )}

        <div ref={streamEndRef} />
      </main>

      <footer className="sticky bottom-0 space-y-2 border-t border-paper-line bg-paper/90 px-4 py-3 backdrop-blur">
        <div className="flex items-end gap-2">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onFocus={() => setComposerFocused(true)}
            onBlur={() => setComposerFocused(false)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                send()
              }
            }}
            rows={1}
            placeholder="Tell the agent what to do…"
            className="max-h-32 min-h-[44px] flex-1 resize-none rounded-xl border border-paper-line bg-paper-surface px-3 py-2.5 text-body text-text outline-none focus:border-accent"
          />
          <Button
            variant="primary"
            onClick={send}
            disabled={!text.trim() || state.status !== "connected"}
            loading={sendPending?.status === "pending"}
          >
            Send
          </Button>
        </div>
        <Button
          variant="danger"
          className="w-full"
          onClick={abort}
          disabled={!isRunning}
          loading={abortPending?.status === "pending"}
        >
          Stop
        </Button>
        {/* Ends the session for good (#137): stops its agent process and frees
            the slot. Other sessions on the host are unaffected. */}
        <Button
          variant="ghost"
          size="sm"
          className="w-full"
          onClick={() => {
            sendCommand({ type: "session.close", sessionId })
            router.back()
          }}
          disabled={state.status !== "connected" || !session}
        >
          End session
        </Button>
        {abortPending?.status === "failed" ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption text-error">Stop didn’t go through</span>
            <Button variant="primary" size="sm" onClick={() => retryCommand(abortPending.id)}>
              Retry
            </Button>
          </div>
        ) : null}
      </footer>
    </>
  )
}

/**
 * Local echo of a just-sent prompt (#111). The protocol never echoes the
 * user's own message back, so this is the only place it's ever rendered —
 * it stays in the feed after confirming (just losing its pending dot), it
 * doesn't disappear once real agent activity starts.
 */
function PromptEcho({
  pending,
  onRetry,
}: {
  pending: PendingCommand
  onRetry: (id: string) => void
}) {
  return (
    <div className="space-y-1 text-right">
      <div className="whitespace-pre-wrap text-body leading-relaxed text-text-muted">
        {pending.text}
      </div>
      {pending.status === "pending" ? (
        <div className="flex items-center justify-end gap-1.5 text-caption text-text-muted">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-text-muted" />
          Sending…
        </div>
      ) : pending.status === "failed" ? (
        <div className="flex items-center justify-end gap-2">
          <span className="text-caption text-error">Didn’t go through</span>
          <Button variant="primary" size="sm" onClick={() => onRetry(pending.id)}>
            Retry
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** A prompt another viewer of this session sent (#141), with who sent it. */
function TeammatePromptLine({ prompt, author }: { prompt: TeammatePrompt; author: string }) {
  return (
    <div className="space-y-1 text-right">
      <div className="text-caption text-text-muted">{author} steered</div>
      <div className="whitespace-pre-wrap text-body leading-relaxed text-text-muted">
        {prompt.text}
        {prompt.truncated ? "…" : ""}
      </div>
    </div>
  )
}
