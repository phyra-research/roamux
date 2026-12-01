"use client"

import type { PendingCommand, SessionCheckpoints } from "@/lib/types"
import { type CheckpointConfig, DEFAULT_CHECKPOINTS } from "@openremote/protocol"
import { useState } from "react"

const OPTIONS: Array<{ key: "plan" | "fileWrite" | "command"; label: string }> = [
  { key: "plan", label: "Before running a plan" },
  { key: "fileWrite", label: "Before writing files" },
  { key: "command", label: "Before running commands" },
]

/**
 * Per-session checkpoints (#140): ask the agent to pause for approval before a
 * plan executes, a file is written, or a command runs. Collapsed by default.
 *
 * State comes from the host's `checkpoints.updated` reply. An older host
 * ignores `checkpoints.set` entirely, so a set that never gets a reply (the
 * optimistic command fails) is shown as "not supported".
 */
export function CheckpointsControl({
  current,
  pending,
  onChange,
}: {
  current?: SessionCheckpoints
  /** The latest checkpoints.set for this session, if any (#111 tracking). */
  pending?: PendingCommand
  onChange: (next: CheckpointConfig) => void
}) {
  const [open, setOpen] = useState(false)
  // Show the requested state while the set is in flight, then the host's reply.
  const requested =
    pending?.status === "pending" && pending.command.type === "checkpoints.set"
      ? pending.command.checkpoints
      : undefined
  const config = requested ?? current?.checkpoints ?? DEFAULT_CHECKPOINTS
  const active = OPTIONS.filter((o) => config[o.key]).length
  const unsupported = current?.supported === false || (!current && pending?.status === "failed")
  const busy = pending?.status === "pending"

  return (
    <section className="rounded-xl border border-paper-line bg-paper-surface">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center justify-between px-3 py-2 text-left text-body text-text"
      >
        <span>Checkpoints</span>
        <span className="text-caption text-text-muted">
          {active > 0 ? `${active} on` : "off"} {open ? "▾" : "▸"}
        </span>
      </button>
      {open ? (
        <div className="space-y-2 border-t border-paper-line px-3 py-2">
          {OPTIONS.map((o) => (
            <label key={o.key} className="flex items-center justify-between gap-3 text-body">
              <span className="text-text">{o.label}</span>
              <input
                type="checkbox"
                className="h-5 w-5 accent-accent"
                checked={config[o.key]}
                disabled={busy || current?.supported === false}
                onChange={(e) => onChange({ ...config, [o.key]: e.target.checked })}
              />
            </label>
          ))}
          {unsupported ? (
            <p className="text-caption text-text-muted">
              This agent or host can't pause at checkpoints yet.
            </p>
          ) : (
            <p className="text-caption text-text-muted">
              The agent pauses and asks you first. Unanswered requests are denied after a timeout.
            </p>
          )}
        </div>
      ) : null}
    </section>
  )
}
