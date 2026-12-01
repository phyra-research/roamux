import {
  type AgentEvent,
  type CollabAuthor,
  MAX_COMMENT_HISTORY,
  type PresenceMember,
  type SessionComment,
} from "@openremote/protocol"

/** A prompt someone else (another tab/device/teammate) sent to this session (#141). */
export type TeammatePrompt = {
  commandId: string
  author: CollabAuthor
  text: string
  truncated?: boolean
  at: number
}

/** A review someone submitted on this session (#143), as broadcast by the host. */
export type ReviewRecord = Omit<Extract<AgentEvent, { type: "review.submitted" }>, "type"> & {
  at: number
}

/** Client-side collaboration state, keyed by sessionId (#141). */
export type CollabState = {
  presence: Record<string, PresenceMember[]>
  comments: Record<string, SessionComment[]>
  teammatePrompts: Record<string, TeammatePrompt[]>
  /** #143: recent reviews (who approved / requested changes), newest last. */
  reviews: Record<string, ReviewRecord[]>
  /** Sessions whose host has answered any collab message (i.e. supports #141). */
  collabSupported: Record<string, true>
}

export const EMPTY_COLLAB: CollabState = {
  presence: {},
  comments: {},
  teammatePrompts: {},
  reviews: {},
  collabSupported: {},
}

const COLLAB_TYPES = new Set<AgentEvent["type"]>([
  "presence.snapshot",
  "comment.added",
  "comment.delivered",
  "comments.snapshot",
  "prompt.echo",
  "review.submitted",
])

/** Keep the client's copy bounded the same way the host bounds its history. */
const MAX_KEPT = MAX_COMMENT_HISTORY
const MAX_TEAMMATE_PROMPTS = 100
const MAX_REVIEWS = 20

export function isCollabEvent(event: AgentEvent): boolean {
  return COLLAB_TYPES.has(event.type)
}

/**
 * Fold one collab event into state. Pure. `isMine(commandId)` says whether a
 * prompt echo is for a command this tab sent (already shown as a local echo).
 */
export function applyCollabEvent(
  state: CollabState,
  sessionId: string,
  event: AgentEvent,
  isMine: (commandId: string) => boolean,
  now: number,
): CollabState {
  const collabSupported = state.collabSupported[sessionId]
    ? state.collabSupported
    : { ...state.collabSupported, [sessionId]: true as const }
  const base = { ...state, collabSupported }
  switch (event.type) {
    case "presence.snapshot":
      return { ...base, presence: { ...state.presence, [sessionId]: event.members } }
    case "comments.snapshot": {
      // #143: diff-line comments arrive in a second, appended snapshot.
      if (!event.append) {
        return { ...base, comments: { ...state.comments, [sessionId]: event.comments } }
      }
      const list = state.comments[sessionId] ?? []
      const byId = new Map(list.map((c) => [c.id, c]))
      for (const c of event.comments) if (!byId.has(c.id)) byId.set(c.id, c)
      const merged = [...byId.values()]
      merged.sort((a, b) => a.createdAt - b.createdAt)
      return { ...base, comments: { ...state.comments, [sessionId]: merged.slice(-MAX_KEPT) } }
    }
    case "comment.added": {
      const list = state.comments[sessionId] ?? []
      if (list.some((c) => c.id === event.comment.id)) return base
      return {
        ...base,
        comments: { ...state.comments, [sessionId]: [...list, event.comment].slice(-MAX_KEPT) },
      }
    }
    case "comment.delivered": {
      const ids = new Set(event.commentIds)
      const list = (state.comments[sessionId] ?? []).map((c) =>
        ids.has(c.id) ? { ...c, delivery: "sent" as const } : c,
      )
      return { ...base, comments: { ...state.comments, [sessionId]: list } }
    }
    case "prompt.echo": {
      if (isMine(event.commandId)) return base
      const list = state.teammatePrompts[sessionId] ?? []
      if (list.some((p) => p.commandId === event.commandId)) return base
      const entry: TeammatePrompt = {
        commandId: event.commandId,
        author: event.author,
        text: event.text,
        ...(event.truncated ? { truncated: true } : {}),
        at: now,
      }
      return {
        ...base,
        teammatePrompts: {
          ...state.teammatePrompts,
          [sessionId]: [...list, entry].slice(-MAX_TEAMMATE_PROMPTS),
        },
      }
    }
    case "review.submitted": {
      const { type: _type, ...rest } = event
      const list = state.reviews[sessionId] ?? []
      if (list.some((r) => r.reviewId === event.reviewId)) return base
      return {
        ...base,
        reviews: {
          ...state.reviews,
          [sessionId]: [...list, { ...rest, at: now }].slice(-MAX_REVIEWS),
        },
      }
    }
    default:
      return state
  }
}
