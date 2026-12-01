import { z } from "zod"
import { CheckpointConfigSchema, FeedbackSchema } from "./approval.js"
import {
  CommentAnchorSchema,
  CommentTextSchema,
  PresenceStateSchema,
  ViewerIdSchema,
  ViewerLabelSchema,
} from "./collab.js"
import {
  MAX_REVIEW_COMMENTS,
  ReviewCommentSchema,
  ReviewVerdictSchema,
  checkReview,
} from "./review.js"

/**
 * RemoteCommand — the *only* things a remote client is allowed to ask a host to
 * do. This is the entire remote-control surface. Adding a capability means
 * adding a variant here (and a matching handler in the host) — there is no
 * generic "run this" escape hatch, by design (see CLAUDE.md §3).
 */
export const RemoteCommandSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("prompt.send"),
      sessionId: z.string(),
      text: z.string().min(1),
      // #141 (optional; older hosts strip it): which tab sent it, so the echo
      // other viewers see names the right device.
      viewerId: ViewerIdSchema.optional(),
    }),
    z.object({
      type: z.literal("session.abort"),
      sessionId: z.string(),
    }),
    z.object({
      type: z.literal("permission.respond"),
      sessionId: z.string(),
      permissionId: z.string(),
      response: z.enum(["allow", "deny"]),
      // #140: corrective feedback ("do X instead"). Only valid with "deny" — it
      // declines this action and the host routes the text into the agent's next
      // turn. An older host strips this field and just denies (non-breaking).
      feedback: FeedbackSchema.optional(),
    }),
    z.object({
      // Create a daemon-owned session. Clients reference an APPROVED projectId and
      // a harnessType — never a filesystem path or shell string (Beta §13.2). The
      // daemon maps projectId → local path and validates the harness is installed.
      type: z.literal("session.create"),
      projectId: z.string(),
      harnessType: z.string(),
      initialPrompt: z.string().optional(),
      /** #140: optional checkpoints to apply before the first prompt runs. */
      checkpoints: CheckpointConfigSchema.optional(),
      // Run the session in its own git worktree on a fresh branch (#138). Opt-in;
      // only offered for projects whose ProjectInfo says `worktrees: true`, so a
      // new client never sends it to an old host (which would strip it and run in
      // the main checkout).
      worktree: z.boolean().optional(),
    }),
    z.object({
      // Ask the host to (re)send its current session list. Cheap, idempotent.
      type: z.literal("sessions.list"),
    }),
    z.object({
      // Ask the host for the set of files the agent changed in this session. The
      // host replies with a `diff.snapshot` event on the session's channel.
      type: z.literal("diff.request"),
      sessionId: z.string(),
    }),
    z.object({
      // Ask the host to (re)send its approved projects + installed harnesses, so
      // the New Session UI can populate its pickers.
      type: z.literal("projects.list"),
    }),
    z.object({
      // End a session (#137): stop its run, release its subprocess, free its slot
      // under the host's max-concurrent-sessions limit. Other sessions are
      // untouched. Unlike session.abort, the session is gone afterwards.
      type: z.literal("session.close"),
      sessionId: z.string(),
    }),
    z.object({
      // #140: set this session's checkpoints (pause before plan / file writes /
      // commands). The host replies with `checkpoints.updated`. An older host
      // doesn't know this variant and drops the frame (harmless); the UI treats
      // "no reply" as unsupported.
      type: z.literal("checkpoints.set"),
      sessionId: z.string(),
      checkpoints: CheckpointConfigSchema,
    }),
    // ── #141 collaboration (host-mediated; see collab.ts) ──────────────────
    z.object({
      // Heartbeat: "this tab is on this session". Re-sent every ~20s; the host
      // expires a viewer it hasn't heard from. Replies with `presence.snapshot`.
      type: z.literal("presence.update"),
      sessionId: z.string(),
      viewerId: ViewerIdSchema,
      state: PresenceStateSchema,
      label: ViewerLabelSchema.optional(),
    }),
    z.object({
      type: z.literal("presence.leave"),
      sessionId: z.string(),
      viewerId: ViewerIdSchema,
    }),
    z.object({
      // A comment on the session (or a plan step). With `toAgent`, the host
      // queues it and folds it into the agent's next turn once the run ends.
      type: z.literal("comment.post"),
      sessionId: z.string(),
      viewerId: ViewerIdSchema,
      text: CommentTextSchema,
      anchor: CommentAnchorSchema.optional(),
      toAgent: z.boolean().default(false),
      label: ViewerLabelSchema.optional(),
    }),
    z.object({
      // Late joiner catch-up: host replies with `comments.snapshot` + presence.
      type: z.literal("comments.list"),
      sessionId: z.string(),
    }),
    z.object({
      // #143: a review in one step — inline comments (queued for the agent
      // through #141's comment queue) plus a verdict on a pending #140
      // approval. `request_changes` = deny + the comments as feedback; without
      // a permissionId it just sends the comments as the agent's next turn.
      // An older host drops this variant whole (nothing half-applied).
      type: z.literal("review.submit"),
      sessionId: z.string(),
      viewerId: ViewerIdSchema,
      verdict: ReviewVerdictSchema,
      permissionId: z.string().min(1).max(200).optional(),
      comments: z.array(ReviewCommentSchema).max(MAX_REVIEW_COMMENTS).default([]),
      summary: CommentTextSchema.optional(),
      label: ViewerLabelSchema.optional(),
    }),
  ])
  .superRefine((cmd, ctx) => {
    if (
      cmd.type === "permission.respond" &&
      cmd.feedback !== undefined &&
      cmd.response !== "deny"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["feedback"],
        message: 'feedback is only valid with response "deny"',
      })
    }
    if (cmd.type === "review.submit") {
      checkReview(cmd, (path, message) =>
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message }),
      )
    }
  })

export type RemoteCommand = z.infer<typeof RemoteCommandSchema>
export type RemoteCommandType = RemoteCommand["type"]
