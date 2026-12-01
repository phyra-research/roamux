import { z } from "zod"

/**
 * Collaboration (#141): presence ("who is viewing / steering this session") and
 * session comments, optionally routed into the agent's next turn.
 *
 * Everything is HOST-MEDIATED: clients send commands, the host authorizes the
 * sender (by the transport-stamped sender id, never a self-declared one),
 * redacts, caps, and re-emits events on the channel the session already lives
 * on. Nothing here changes channel naming or scoping.
 *
 * Versioning follows #140: these are new command/event variants and new
 * optional shapes, so `protocolVersion` stays 1. An older peer fails to parse a
 * frame carrying an unknown variant and drops it whole (no partial effect).
 */

/** Hard caps — a comment can never balloon a frame or an agent prompt. */
export const MAX_COMMENT_CHARS = 2_000
export const MAX_LABEL_CHARS = 64
export const MAX_VIEWER_ID_CHARS = 64
/** Per-session comment history the host keeps (in memory) and replays. */
export const MAX_COMMENT_HISTORY = 200

/** A comment body. Trimmed; empty comments are rejected. */
export const CommentTextSchema = z.string().trim().min(1).max(MAX_COMMENT_CHARS)

/**
 * Opaque per-tab id chosen by the client. It only distinguishes one user's own
 * tabs/devices from each other; it carries no authority (the host keys
 * presence by verified user id + this id).
 */
export const ViewerIdSchema = z
  .string()
  .min(1)
  .max(MAX_VIEWER_ID_CHARS)
  .regex(/^[A-Za-z0-9_-]+$/)

/** Self-declared display hint ("Alex · phone"). Never used for authorization. */
export const ViewerLabelSchema = z.string().trim().min(1).max(MAX_LABEL_CHARS)

/** `steering` = has the composer focused / is typing; `viewing` otherwise. */
export const PresenceStateSchema = z.enum(["viewing", "steering"])
export type PresenceState = z.infer<typeof PresenceStateSchema>

/**
 * A repo-relative path as it appears in a diff. Never absolute and never
 * climbing out of the repo: a client can't use an anchor to name a host path.
 */
export const RepoPathSchema = z
  .string()
  .min(1)
  .max(1_000)
  .refine(
    (p) =>
      !/^[/\\]/.test(p) &&
      !/^[A-Za-z]:/.test(p) &&
      !p.includes("\0") &&
      !p.split(/[/\\]/).includes(".."),
    { message: "path must be repo-relative" },
  )

/**
 * #143: one line of a session's diff. `side` picks the old (base) or new line
 * number in the unified diff; `revision` is the host-stamped
 * `ChangedFile.revision` the comment was written against, so a later diff
 * with a different revision marks the anchor stale. `base` is the worktree
 * base label (#138), when the diff has one.
 */
export const DiffLineAnchorSchema = z.object({
  kind: z.literal("diff_line"),
  path: RepoPathSchema,
  line: z.number().int().min(1).max(1_000_000),
  side: z.enum(["old", "new"]),
  revision: z.string().min(1).max(64),
  base: z.string().max(200).optional(),
})
export type DiffLineAnchor = z.infer<typeof DiffLineAnchorSchema>

/**
 * What a comment is about: the session as a whole, one step of a plan
 * approval, or (#143) one line of the session's diff.
 */
export const CommentAnchorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("session") }),
  z.object({
    kind: z.literal("plan_step"),
    permissionId: z.string().min(1).max(200),
    stepIndex: z.number().int().nonnegative().max(1_000),
  }),
  DiffLineAnchorSchema,
])
export type CommentAnchor = z.infer<typeof CommentAnchorSchema>

/** Who wrote/is present. `userId` is host-derived from the verified sender. */
export const CollabAuthorSchema = z.object({
  userId: z.string().max(200),
  label: z.string().max(MAX_LABEL_CHARS),
})
export type CollabAuthor = z.infer<typeof CollabAuthorSchema>

export const PresenceMemberSchema = z.object({
  viewerId: ViewerIdSchema,
  userId: z.string().max(200),
  label: z.string().max(MAX_LABEL_CHARS),
  state: PresenceStateSchema,
  /** ms epoch the viewer joined. */
  since: z.number(),
})
export type PresenceMember = z.infer<typeof PresenceMemberSchema>

/**
 * Agent delivery state of a comment:
 * - `none`   — a comment for humans only (toAgent=false)
 * - `queued` — waiting for the current run to end
 * - `sent`   — folded into an agent turn
 */
export const CommentDeliverySchema = z.enum(["none", "queued", "sent"])
export type CommentDelivery = z.infer<typeof CommentDeliverySchema>

export const SessionCommentSchema = z.object({
  id: z.string().max(100),
  author: CollabAuthorSchema,
  /** Already redacted by the host. */
  text: z.string().max(MAX_COMMENT_CHARS),
  anchor: CommentAnchorSchema,
  toAgent: z.boolean(),
  delivery: CommentDeliverySchema,
  createdAt: z.number(),
})
export type SessionComment = z.infer<typeof SessionCommentSchema>
