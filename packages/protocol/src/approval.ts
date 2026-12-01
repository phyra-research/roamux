import { z } from "zod"

/**
 * Human-in-the-loop approvals (#140). These shapes ride INSIDE existing v1
 * messages as optional fields (plus one new command / one new event), so the
 * envelope's `protocolVersion` stays 1: per docs/architecture.md a bump marks
 * an explicit breaking change, and none of this breaks a v1 parser — unknown
 * optional fields are stripped by Zod, and an unknown new variant is dropped by
 * the old peer exactly like any other unrecognised frame (no crash, no partial
 * effect).
 */

/** Hard caps so a preview can never balloon a frame. */
export const MAX_PREVIEW_CHARS = 64_000
export const MAX_FEEDBACK_CHARS = 4_000
export const MAX_PLAN_STEPS = 50

/**
 * Exactly what the agent wants to do, normalized and already REDACTED by the
 * host before it is put on the wire (CLAUDE.md §3.4).
 */
export const ApprovalActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("command"),
    command: z.string().max(MAX_PREVIEW_CHARS),
    /** Repo-relative or display-only working dir label; never required. */
    cwd: z.string().max(1_000).optional(),
  }),
  z.object({
    kind: z.literal("file_edit"),
    path: z.string().max(1_000),
    /** Unified diff of the proposed change. */
    diff: z.string().max(MAX_PREVIEW_CHARS),
    truncated: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("plan"),
    steps: z.array(z.string().max(2_000)).max(MAX_PLAN_STEPS),
  }),
  z.object({
    kind: z.literal("other"),
    summary: z.string().max(MAX_PREVIEW_CHARS),
  }),
])
export type ApprovalAction = z.infer<typeof ApprovalActionSchema>

/** The kinds of action a session can ask to pause before. */
export const CheckpointKindSchema = z.enum(["plan", "file_write", "command"])
export type CheckpointKind = z.infer<typeof CheckpointKindSchema>

/** Approval timeout bounds (ms). A pending approval is denied when it expires. */
export const MIN_APPROVAL_TIMEOUT_MS = 10_000
export const MAX_APPROVAL_TIMEOUT_MS = 60 * 60_000

/** Per-session checkpoint config. Everything off by default = today's behaviour. */
export const CheckpointConfigSchema = z.object({
  plan: z.boolean().default(false),
  fileWrite: z.boolean().default(false),
  command: z.boolean().default(false),
  timeoutMs: z.number().int().min(MIN_APPROVAL_TIMEOUT_MS).max(MAX_APPROVAL_TIMEOUT_MS).optional(),
})
export type CheckpointConfig = z.infer<typeof CheckpointConfigSchema>

export const DEFAULT_CHECKPOINTS: CheckpointConfig = {
  plan: false,
  fileWrite: false,
  command: false,
}

/** Why a permission was resolved. Absent on events from older hosts. */
export const ResolutionReasonSchema = z.enum(["user", "timeout", "session_stopped"])
export type ResolutionReason = z.infer<typeof ResolutionReasonSchema>

/** Corrective feedback text ("do X instead"). */
export const FeedbackSchema = z.string().trim().min(1).max(MAX_FEEDBACK_CHARS)
