"use client"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/cn"
import { useRelay } from "@/lib/relay-provider"
import { useEffect, useState } from "react"

const LAST_PROJECT_KEY_PREFIX = "roamux.lastProject."

// Client-side only (no relay-client.ts / capability-fetch changes): the
// server has no concept of "last used project," so this is purely a local
// convenience, scoped per host since projects are host-specific.
function readLastProject(hostId: string): string | null {
  if (typeof window === "undefined") return null
  return window.localStorage.getItem(LAST_PROJECT_KEY_PREFIX + hostId)
}
function writeLastProject(hostId: string, projectId: string): void {
  if (typeof window === "undefined") return
  window.localStorage.setItem(LAST_PROJECT_KEY_PREFIX + hostId, projectId)
}

/**
 * New Session flow (Beta §3.2): pick an approved project + an agent (harness),
 * type an initial instruction, and Start. Sends `session.create` with a
 * projectId + harnessType — never a path. Populated from the host's
 * `projects.snapshot` (requested via `projects.list` on open).
 */
export function NewSession({ hostId, onClose }: { hostId: string; onClose: () => void }) {
  const { state, sendCommand } = useRelay()
  const caps = state.capabilities
  const [projectId, setProjectId] = useState("")
  const [harnessType, setHarnessType] = useState("")
  const [prompt, setPrompt] = useState("")
  /** Run in its own git worktree + branch (#138); only for projects that support it. */
  const [isolated, setIsolated] = useState(false)
  const [starting, setStarting] = useState(false)
  /** When we sent session.create, and how many sessions existed then. */
  const [sent, setSent] = useState<{ at: number; count: number } | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Resolve a pending create (#137): a new session showed up → close; the host
  // refused (e.g. it's at its concurrent-session limit) → stay open and say why.
  useEffect(() => {
    if (!sent) return
    const r = state.rejection
    if (r && r.command === "session.create" && r.at >= sent.at) {
      setError(r.message)
      setStarting(false)
      setSent(null)
    } else if (state.sessions.length > sent.count) {
      onClose()
    }
  }, [sent, state.rejection, state.sessions.length, onClose])

  // Fallback: no reply at all (old host / dropped frame) — close as before.
  useEffect(() => {
    if (!sent) return
    const t = setTimeout(onClose, 4000)
    return () => clearTimeout(t)
  }, [sent, onClose])

  // Ask the host for its projects + harnesses. Keep asking (every 1.5s) until
  // they arrive — robust against connection-timing races: the send is a no-op
  // when not yet connected, and once the account channel is up the host replies.
  useEffect(() => {
    if (caps) return
    sendCommand({ type: "projects.list" })
    const t = setInterval(() => sendCommand({ type: "projects.list" }), 1500)
    return () => clearInterval(t)
  }, [caps, sendCommand])

  // Default the pickers once capabilities arrive: the last project used on
  // this host, if it's still offered, else the first one; the first (usually
  // only) harness.
  useEffect(() => {
    const firstProject = caps?.projects[0]
    if (firstProject && !projectId) {
      const last = readLastProject(hostId)
      const stillOffered = last ? caps.projects.some((p) => p.id === last) : false
      setProjectId(stillOffered && last ? last : firstProject.id)
    }
    const firstHarness = caps?.harnesses[0]
    if (firstHarness && !harnessType) setHarnessType(firstHarness.id)
  }, [caps, projectId, harnessType, hostId])

  const ready = projectId && harnessType && !starting
  const canIsolate = caps?.projects.find((p) => p.id === projectId)?.worktrees === true

  function start() {
    if (!ready) return
    setStarting(true)
    setError(null)
    setSent({ at: Date.now(), count: state.sessions.length })
    writeLastProject(hostId, projectId)
    sendCommand({
      type: "session.create",
      projectId,
      harnessType,
      ...(prompt.trim() ? { initialPrompt: prompt.trim() } : {}),
      ...(isolated && canIsolate ? { worktree: true } : {}),
    })
    // The host replies with a fresh sessions snapshot (or command.rejected);
    // the effects above close the form or show the error.
  }

  return (
    <Card variant="outlined" className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-title font-semibold text-text">New session</h3>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
      </div>

      {!caps ? (
        <div className="space-y-4">
          <div className="space-y-1">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-9 w-full rounded-lg" />
          </div>
          <div className="space-y-1">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-9 w-full rounded-lg" />
          </div>
          <Skeleton className="h-20 w-full rounded-lg" />
          <Skeleton className="h-11 w-full rounded-xl" />
          {/* Diagnostics: surface the live connection state so we can see where
              this is stuck (connecting vs connected-but-no-reply). */}
          <p className="text-caption text-text-muted">
            connection: <span className="text-text-muted">{state.status}</span> · machines:{" "}
            <span className="text-text-muted">{state.hosts.length}</span>
          </p>
          <button
            type="button"
            onClick={() => sendCommand({ type: "projects.list" })}
            className="rounded-lg border border-paper-line px-2.5 py-1 text-caption text-text-muted transition-colors hover:text-text"
          >
            Retry
          </button>
        </div>
      ) : caps.projects.length === 0 || caps.harnesses.length === 0 ? (
        <p className="text-body text-text-muted">
          No approved projects or installed agents on this host yet.
        </p>
      ) : (
        <>
          <Field label="Project">
            <OptionList
              options={caps.projects.map((p) => ({ id: p.id, label: p.label }))}
              selected={projectId}
              onSelect={setProjectId}
            />
          </Field>

          <Field label="Agent">
            {caps.harnesses.length === 1 ? (
              // Nothing to choose — shown as the same "selected" chip an
              // OptionList would render, not a picker.
              <div className="rounded-xl border border-accent bg-accent/10 px-3 py-2.5 text-body text-text">
                {caps.harnesses[0].displayName}
              </div>
            ) : (
              <OptionList
                options={caps.harnesses.map((h) => ({ id: h.id, label: h.displayName }))}
                selected={harnessType}
                onSelect={setHarnessType}
              />
            )}
          </Field>

          {canIsolate ? (
            <label className="flex items-start gap-2 text-body text-text">
              <input
                type="checkbox"
                checked={isolated}
                onChange={(e) => setIsolated(e.target.checked)}
                className="mt-1 accent-accent"
              />
              <span>
                Isolated branch
                <span className="block text-caption text-text-muted">
                  Own git worktree on a new branch, cut from the last commit; your checkout is
                  untouched.
                </span>
              </span>
            </label>
          ) : null}

          <Field label="Task">
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="What should the agent do?"
              rows={3}
              className="w-full resize-none rounded-lg border border-paper-line bg-paper px-3 py-2 text-body text-text outline-none focus:border-accent"
            />
          </Field>

          {error ? <p className="text-caption text-error">{error}</p> : null}

          <Button
            variant="primary"
            className="w-full"
            onClick={start}
            disabled={!ready}
            loading={starting}
          >
            {starting ? "Starting…" : "Start Agent"}
          </Button>
        </>
      )}
    </Card>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="block space-y-1.5">
      <span className="text-caption uppercase tracking-wider text-text-muted">{label}</span>
      {children}
    </div>
  )
}

/**
 * A tappable list of options — the selected one gets an indigo border/tint
 * (a UI-selection indicator, not a semantic claim) so the current choice
 * stays visible, unlike a closed <select>.
 */
function OptionList({
  options,
  selected,
  onSelect,
}: {
  options: Array<{ id: string; label: string }>
  selected: string
  onSelect: (id: string) => void
}) {
  return (
    <div className="space-y-1.5">
      {options.map((opt) => {
        const active = opt.id === selected
        return (
          <button
            key={opt.id}
            type="button"
            onClick={() => onSelect(opt.id)}
            aria-pressed={active}
            className={cn(
              "w-full truncate rounded-xl border px-3 py-2.5 text-left text-body transition-colors",
              active
                ? "border-accent bg-accent/10 text-text"
                : "border-paper-line bg-paper text-text-muted active:bg-paper-line",
            )}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}
