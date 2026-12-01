"use client"

import { Patch } from "@/components/diff-view"
import { Button } from "@/components/ui/button"
import type { PendingCommand, PendingPermission } from "@/lib/types"
import type { ApprovalAction, CheckpointKind } from "@openremote/protocol"
import { useEffect, useState } from "react"

const CHECKPOINT_LABEL: Record<CheckpointKind, string> = {
  plan: "Checkpoint · before running the plan",
  file_write: "Checkpoint · before writing a file",
  command: "Checkpoint · before running a command",
}

/**
 * The headline product feature: a remote approval prompt. When the agent asks
 * to do something, this card shows EXACTLY what (the command, the file diff, or
 * the plan — redacted by the host) and lets the user Allow, Deny, or Deny with
 * corrective feedback ("do X instead", #140), which the host routes into the
 * agent's next turn.
 *
 * Feedback is offered only when the host sent a structured request (`action` /
 * `expiresAt`), i.e. a #140+ host. An older host would still just deny.
 *
 * Not built on the shared <Card> primitive: Card's own variant classes set
 * border-color and background, and this needs a warning-tinted border/bg
 * instead — overriding via className isn't reliable (conflicting Tailwind
 * utilities resolve by generated-stylesheet order, not by prop order, per
 * cn.ts's own documented caveat), so this matches Card's shape constants
 * (rounded-2xl px-4 py-3) directly rather than risk the override.
 */
export function PermissionCard({
  permission,
  onRespond,
  pending,
  onRetry,
  onCommentStep,
}: {
  permission: PendingPermission
  onRespond: (response: "allow" | "deny", feedback?: string) => void
  /** The in-flight/failed permission.respond command for THIS permission, if any (#111). */
  pending?: PendingCommand
  onRetry: (id: string) => void
  /** #141: comment on one step of a plan (opens the comments panel anchored to it). */
  onCommentStep?: (stepIndex: number) => void
}) {
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [feedback, setFeedback] = useState("")

  // Only meaningful when pending.kind === "permission", which is the only
  // kind this component is ever handed.
  const sent = pending?.command.type === "permission.respond" ? pending.command : undefined
  const busy = pending?.status === "pending"
  const sentFeedback = sent?.feedback !== undefined
  const supportsFeedback = permission.action !== undefined || permission.expiresAt !== undefined

  return (
    <div className="space-y-3 rounded-2xl border border-warning/40 bg-warning/5 px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-body font-semibold text-warning">
          <span>⚠</span>
          {permission.checkpoint ? CHECKPOINT_LABEL[permission.checkpoint] : "Permission required"}
        </div>
        {permission.expiresAt ? <Countdown until={permission.expiresAt} /> : null}
      </div>

      {permission.action ? (
        <ActionPreview action={permission.action} onCommentStep={onCommentStep} />
      ) : (
        <p className="font-mono text-body text-text">{permission.description}</p>
      )}
      {permission.tool ? (
        <p className="text-caption text-text-muted">tool: {permission.tool}</p>
      ) : null}

      {pending?.status === "failed" ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption text-error">Didn't go through</span>
          <Button variant="primary" size="sm" onClick={() => onRetry(pending.id)}>
            Retry
          </Button>
        </div>
      ) : feedbackOpen ? (
        <div className="space-y-2">
          <textarea
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            maxLength={4000}
            rows={3}
            // biome-ignore lint/a11y/noAutofocus: the user just asked to type feedback
            autoFocus
            placeholder="Tell the agent what to do instead…"
            className="w-full resize-none rounded-xl border border-paper-line bg-paper-surface px-3 py-2 text-body text-text outline-none focus:border-accent"
          />
          <div className="flex gap-2">
            <Button
              variant="secondary"
              className="flex-1"
              onClick={() => setFeedbackOpen(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              className="flex-1"
              onClick={() => onRespond("deny", feedback.trim())}
              disabled={busy || feedback.trim().length === 0}
              loading={busy && sentFeedback}
            >
              Send feedback
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex gap-2">
            <Button
              variant="danger"
              className="flex-1"
              onClick={() => onRespond("deny")}
              disabled={busy}
              loading={busy && sent?.response === "deny" && !sentFeedback}
            >
              Deny
            </Button>
            <Button
              variant="success"
              className="flex-1"
              onClick={() => onRespond("allow")}
              disabled={busy}
              loading={busy && sent?.response === "allow"}
            >
              Allow
            </Button>
          </div>
          {supportsFeedback ? (
            <Button
              variant="secondary"
              className="w-full"
              onClick={() => setFeedbackOpen(true)}
              disabled={busy}
            >
              Suggest a change…
            </Button>
          ) : null}
        </div>
      )}
    </div>
  )
}

function ActionPreview({
  action,
  onCommentStep,
}: {
  action: ApprovalAction
  onCommentStep?: ((stepIndex: number) => void) | undefined
}) {
  switch (action.kind) {
    case "command":
      return (
        <pre className="overflow-x-auto rounded-lg border border-paper-line bg-paper px-3 py-2 font-mono text-caption text-text">
          $ {action.command}
        </pre>
      )
    case "file_edit":
      return (
        <div className="overflow-hidden rounded-lg border border-paper-line">
          <div className="bg-paper-surface px-2.5 py-1.5 font-mono text-caption text-text">
            {action.path}
            {action.truncated ? <span className="text-text-muted"> (truncated)</span> : null}
          </div>
          <Patch text={action.diff} />
        </div>
      )
    case "plan":
      return (
        <ol className="list-decimal space-y-1 pl-5 text-body text-text">
          {action.steps.map((step, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: plan steps are static + order-stable
            <li key={i}>
              {step}
              {onCommentStep ? (
                <button
                  type="button"
                  onClick={() => onCommentStep(i)}
                  className="ml-2 text-caption text-accent underline-offset-2 hover:underline"
                  aria-label={`Comment on step ${i + 1}`}
                >
                  Comment
                </button>
              ) : null}
            </li>
          ))}
        </ol>
      )
    case "other":
      return <p className="text-body text-text">{action.summary}</p>
  }
}

/** "auto-denies in 9:41" — ticks once a second until the host's deadline. */
function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const left = Math.max(0, Math.round((until - now) / 1000))
  const mm = Math.floor(left / 60)
  const ss = String(left % 60).padStart(2, "0")
  return (
    <span className="shrink-0 text-caption text-text-muted">
      auto-denies in {mm}:{ss}
    </span>
  )
}
