import type {
  AgentEvent,
  ApprovalAction,
  ChangedFile,
  CheckpointConfig,
  CheckpointKind,
  RemoteCommand,
} from "@openremote/protocol"

/** A single rendered line in a session's live event log. */
export type TimelineEntry = {
  key: string
  sequence?: number
  event: AgentEvent
  at: number
}

/** The latest diff.snapshot for a session, as held in client state. */
export type DiffView = {
  files: ChangedFile[]
  error?: string
  /** Worktree sessions (#138): the session's branch and what it was cut from. */
  branch?: string
  base?: string
  /** When this snapshot landed — also the key the loading hook watches. */
  at: number
}

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "unpaired"

/** A permission awaiting a user decision, surfaced to the UI. */
export type PendingPermission = {
  sessionId: string
  permissionId: string
  description: string
  tool?: string
  /** #140: exactly what the agent wants to do (host-redacted). Absent on old hosts. */
  action?: ApprovalAction
  /** #140: the checkpoint that paused the run, if it wasn't a runtime prompt. */
  checkpoint?: CheckpointKind
  /** #140: when the host auto-denies it (epoch ms). */
  expiresAt?: number
}

/** #140: a session's checkpoint config as last reported by the host. */
export type SessionCheckpoints = {
  checkpoints: CheckpointConfig
  /** False when this session's agent can't pause at checkpoints. */
  supported: boolean
}

export type PendingCommandKind =
  | "prompt"
  | "abort"
  | "permission"
  | "checkpoints"
  | "comment"
  | "review"
export type PendingCommandStatus = "pending" | "confirmed" | "failed"

/**
 * A command tracked client-side from the moment it's sent for optimistic UI
 * feedback (#111). The protocol has no per-command ack, so "confirmed" is
 * inferred from existing session state (new events, session status flipping,
 * permission resolution) — never a real server acknowledgement.
 */
export type PendingCommand = {
  id: string
  sessionId: string
  kind: PendingCommandKind
  command: RemoteCommand
  status: PendingCommandStatus
  createdAt: number
  /** Only meaningful for kind "prompt" — the text to echo in the timeline. */
  text?: string
  /** Envelope messageId of the latest send (#141: the host keys echoes/comments by it). */
  messageId?: string
}
