"use client"

import type { CollabAuthor, PresenceMember } from "@openremote/protocol"
import { type ReactNode, createContext, useContext, useMemo } from "react"
import { useAuth } from "./use-auth"

/**
 * Who can do what on a session, and how people are named (#141).
 *
 * The collaborative UI (presence, comments, steering) reads ONLY this
 * interface. Today the only implementation is `singleUserMembers`: the channel
 * scoping already guarantees that everyone on a session is the signed-in user
 * on another tab or device. The org model (finpoke's sub-PR) adds an
 * implementation backed by org membership + roles. See docs/org-contract.md.
 */
export interface SessionMembersProvider {
  /** Label this tab announces in presence and on its comments (a display hint). */
  selfLabel(): string
  /** How to show a present viewer. `myViewerId` is this tab's id. */
  describeViewer(member: PresenceMember, myViewerId: string): string
  /** How to show the author of a comment or a steering prompt. */
  describeAuthor(author: CollabAuthor): string
  canComment(sessionId: string): boolean
  canSteer(sessionId: string): boolean
  /** #140 approvals stay owner-only; an org provider would gate this by role. */
  canApprove(sessionId: string): boolean
}

/** A short device hint from the user agent ("phone", "Mac", …). */
function deviceHint(): string {
  if (typeof navigator === "undefined") return "browser"
  const ua = navigator.userAgent
  if (/iPhone|Android.+Mobile/.test(ua)) return "phone"
  if (/iPad|Android/.test(ua)) return "tablet"
  if (/Mac OS X/.test(ua)) return "Mac"
  if (/Windows/.test(ua)) return "Windows"
  if (/Linux/.test(ua)) return "Linux"
  return "browser"
}

/** "dev · Mac" → "Mac" (labels are `${name} · ${device}`; anything else is shown as-is). */
function devicePart(label: string): string {
  return label.split(" · ").pop() || label
}

/** Today's scoping: every viewer of a session is the signed-in user. */
export function singleUserMembers(email: string | null): SessionMembersProvider {
  const name = email?.split("@")[0] || "you"
  return {
    selfLabel: () => `${name} · ${deviceHint()}`,
    // Everyone is you here, so show just the device part of the label.
    describeViewer: (m, myViewerId) =>
      m.viewerId === myViewerId ? "You (this tab)" : `You · ${devicePart(m.label)}`,
    describeAuthor: (a) => `You · ${devicePart(a.label)}`,
    canComment: () => true,
    canSteer: () => true,
    canApprove: () => true,
  }
}

const MembersContext = createContext<SessionMembersProvider | null>(null)

/**
 * Supplies the session-members provider. Pass `provider` to override (the org
 * model will); otherwise it's the single-user provider for the signed-in user.
 */
export function SessionMembersRoot({
  provider,
  children,
}: {
  provider?: SessionMembersProvider
  children: ReactNode
}) {
  const { user } = useAuth()
  const email = user?.email ?? null
  const value = useMemo(() => provider ?? singleUserMembers(email), [provider, email])
  return <MembersContext.Provider value={value}>{children}</MembersContext.Provider>
}

export function useSessionMembers(): SessionMembersProvider {
  return useContext(MembersContext) ?? singleUserMembers(null)
}
