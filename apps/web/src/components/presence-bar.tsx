"use client"

import { useSessionMembers } from "@/lib/session-members"
import type { PresenceMember } from "@openremote/protocol"

/**
 * Who is on this session right now (#141): one chip per tab/device, with a
 * "steering" marker for whoever has the composer active. Renders nothing until
 * the host reports presence (an older host never does).
 */
export function PresenceBar({
  members,
  myViewerId,
}: {
  members: PresenceMember[] | undefined
  myViewerId: string
}) {
  const people = useSessionMembers()
  if (!members || members.length === 0) return null
  // This tab first, then by join time — stable as heartbeats arrive.
  const sorted = [...members].sort((a, b) =>
    a.viewerId === myViewerId ? -1 : b.viewerId === myViewerId ? 1 : a.since - b.since,
  )
  return (
    <div
      className="flex flex-wrap items-center gap-1.5 border-b border-paper-line px-4 py-2"
      aria-label="People on this session"
    >
      <span className="text-caption text-text-muted">{members.length} here</span>
      {sorted.map((m) => {
        const name = people.describeViewer(m, myViewerId)
        return (
          <span
            key={`${m.userId}:${m.viewerId}`}
            title={m.state === "steering" ? `${name} — steering` : name}
            className="inline-flex items-center gap-1.5 rounded-full border border-paper-line bg-paper-surface px-2 py-0.5 text-caption text-text"
          >
            <span
              className={
                m.state === "steering"
                  ? "h-1.5 w-1.5 animate-pulse rounded-full bg-accent"
                  : "h-1.5 w-1.5 rounded-full bg-success"
              }
            />
            {name}
            {m.state === "steering" ? <span className="text-text-muted">· typing</span> : null}
          </span>
        )
      })}
    </div>
  )
}
