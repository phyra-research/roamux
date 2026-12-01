import { z } from "zod"
import {
  ApprovalActionSchema,
  CheckpointConfigSchema,
  CheckpointKindSchema,
  FeedbackSchema,
  ResolutionReasonSchema,
} from "./approval.js"
import {
  CollabAuthorSchema,
  MAX_COMMENT_HISTORY,
  PresenceMemberSchema,
  SessionCommentSchema,
} from "./collab.js"
import { ChangedFileSchema } from "./diff.js"
import { ReviewSubmittedSchema } from "./review.js"

/**
 * AgentEvent — the *normalized* view of anything a coding-agent runtime does.
 *
 * This is deliberately runtime-agnostic. OpenCode, OpenHands, Aider, etc. all
 * get mapped down into this small vocabulary by their AgentAdapter. The web UI
 * only ever renders these — it never sees a runtime-specific shape.
 */
export const AgentEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.started"),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal("assistant.delta"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("assistant.message"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("tool.started"),
    tool: z.string(),
    callId: z.string().optional(),
    input: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("tool.completed"),
    tool: z.string(),
    callId: z.string().optional(),
    output: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("terminal.output"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("file.changed"),
    path: z.string(),
  }),
  z.object({
    // The set of files changed in a session, sent in response to `diff.request`.
    // `error` is set (and `files` empty) when the harness could not produce a diff.
    type: z.literal("diff.snapshot"),
    files: z.array(ChangedFileSchema),
    error: z.string().optional(),
    // Worktree sessions (#138): the diff is the session's branch vs its base.
    branch: z.string().optional(),
    base: z.string().optional(),
  }),
  z.object({
    type: z.literal("permission.requested"),
    permissionId: z.string(),
    description: z.string(),
    tool: z.string().optional(),
    input: z.unknown().optional(),
    // #140 (optional, so v1 clients still parse): the concrete, host-redacted
    // action; which checkpoint triggered the pause (absent for runtime-native
    // permission prompts); and when the host will auto-deny it.
    action: ApprovalActionSchema.optional(),
    checkpoint: CheckpointKindSchema.optional(),
    expiresAt: z.number().optional(),
  }),
  z.object({
    type: z.literal("permission.resolved"),
    permissionId: z.string(),
    // Stays allow|deny so v1 clients parse it; feedback is a deny + text.
    response: z.enum(["allow", "deny"]),
    feedback: FeedbackSchema.optional(),
    reason: ResolutionReasonSchema.optional(),
  }),
  z.object({
    // #140: the session's current checkpoint config. `supported: false` means
    // this session's harness can't enforce checkpoints (UI hides the toggles).
    type: z.literal("checkpoints.updated"),
    checkpoints: CheckpointConfigSchema,
    supported: z.boolean(),
  }),
  // ── #141 collaboration (host-emitted; never open a run) ──────────────────
  z.object({
    // Everyone currently on this session. Sent whenever it changes.
    type: z.literal("presence.snapshot"),
    members: z.array(PresenceMemberSchema).max(100),
  }),
  z.object({
    type: z.literal("comment.added"),
    comment: SessionCommentSchema,
  }),
  z.object({
    // These queued comments were folded into an agent turn.
    type: z.literal("comment.delivered"),
    commentIds: z.array(z.string()).max(MAX_COMMENT_HISTORY),
  }),
  z.object({
    // Comment history (oldest first), sent in reply to `comments.list`.
    type: z.literal("comments.snapshot"),
    comments: z.array(SessionCommentSchema).max(MAX_COMMENT_HISTORY),
    // #143: `true` = add these to the comments already shown instead of
    // replacing them. The host sends diff-line comments in a second, appended
    // snapshot, so an older client (which can't parse that anchor) drops only
    // that frame and keeps the first one.
    append: z.boolean().optional(),
  }),
  ReviewSubmittedSchema,
  z.object({
    // A prompt someone sent to this session, so other viewers see who steered.
    // `commandId` is the sender's envelope messageId (lets it dedupe its own
    // optimistic echo). Text is redacted and capped by the host.
    type: z.literal("prompt.echo"),
    commandId: z.string(),
    author: CollabAuthorSchema,
    text: z.string().max(8_000),
    truncated: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("agent.waiting"),
  }),
  z.object({
    type: z.literal("agent.completed"),
  }),
  z.object({
    type: z.literal("agent.failed"),
    error: z.string(),
  }),
  // ── Run lifecycle (session vs run split, #9) ────────────────────────────────
  // A session is long-lived (host+project+harness); a run is one unit of work
  // inside it (usually one instruction). Run events carry the runId so a client
  // can group activity by run. These are ADDITIVE to the agent.* events above,
  // which the V0 UI still uses for session status.
  z.object({
    type: z.literal("run.started"),
    runId: z.string(),
  }),
  z.object({
    type: z.literal("run.completed"),
    runId: z.string(),
  }),
  z.object({
    type: z.literal("run.failed"),
    runId: z.string(),
    error: z.string(),
  }),
])

export type AgentEvent = z.infer<typeof AgentEventSchema>
export type AgentEventType = AgentEvent["type"]
