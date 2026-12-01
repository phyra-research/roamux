import { z } from "zod"
import { CollabAuthorSchema, CommentAnchorSchema, CommentTextSchema } from "./collab.js"

/**
 * #143 review: a batch of inline comments (on diff lines and plan steps) plus
 * a verdict, submitted in ONE command so "request changes" is atomic — either
 * the whole review lands (comments + approval answer) or none of it does.
 *
 * Built on #141's comment system (same anchors, same agent queue) and #140's
 * approvals (same broker, same feedback → next-turn path). Versioning: a new
 * command/event variant, so `protocolVersion` stays 1; an older host drops
 * `review.submit` whole and the UI falls back to the plain approval card.
 */

/** Per-review caps: they match the host's agent-queue caps (#141). */
export const MAX_REVIEW_COMMENTS = 20
export const MAX_REVIEW_CHARS = 8_000

export const ReviewVerdictSchema = z.enum(["approve", "deny", "request_changes"])
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>

export const ReviewCommentSchema = z.object({
  anchor: CommentAnchorSchema,
  text: CommentTextSchema,
})
export type ReviewComment = z.infer<typeof ReviewCommentSchema>

/** The `review.submit` body's rules, shared by the command union's refine. */
export function checkReview(
  r: {
    verdict: ReviewVerdict
    permissionId?: string | undefined
    comments: ReviewComment[]
    summary?: string | undefined
  },
  addIssue: (path: string, message: string) => void,
): void {
  if (r.verdict !== "request_changes" && r.permissionId === undefined) {
    addIssue("permissionId", `${r.verdict} answers a pending approval: permissionId is required`)
  }
  if (r.verdict === "request_changes" && r.comments.length === 0 && !r.summary) {
    addIssue("comments", "request_changes needs at least one comment or a summary")
  }
  const chars = r.comments.reduce((n, c) => n + c.text.length, 0) + (r.summary?.length ?? 0)
  if (chars > MAX_REVIEW_CHARS) {
    addIssue("comments", `review text exceeds ${MAX_REVIEW_CHARS} characters`)
  }
}

/** Broadcast once a review was applied, so every viewer sees who decided what. */
export const ReviewSubmittedSchema = z.object({
  type: z.literal("review.submitted"),
  /** `r_<command messageId>` — lets the sender confirm its pending command. */
  reviewId: z.string().max(100),
  verdict: ReviewVerdictSchema,
  permissionId: z.string().max(200).optional(),
  author: CollabAuthorSchema,
  commentIds: z.array(z.string().max(100)).max(MAX_REVIEW_COMMENTS),
  summary: z.string().max(2_000).optional(),
})
