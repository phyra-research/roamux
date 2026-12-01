import type { ChangedFile, HostToRelay, RemoteCommand } from "@openremote/protocol"
import type { ApprovalBroker } from "./approval-broker.js"
import type { CollabHub } from "./collab-hub.js"
import type { HostSessionManager } from "./host-session-manager.js"
import type { ReviewCoordinator } from "./review.js"

/**
 * Per-command context. Optional so existing callers keep working; without an
 * approval broker the host falls back to the legacy direct allow/deny path
 * and reports checkpoints as unsupported.
 */
export type CommandContext = {
  approvals?: ApprovalBroker
  /** Transport-authenticated sender (FrameMeta.senderId), if any. */
  senderId?: string
  /** #141 presence/comments. Without it, collab commands are ignored. */
  collab?: CollabHub
  /** The command envelope's messageId (lets a sender dedupe its prompt echo). */
  commandId?: string
  /**
   * #143 review workflow. Without it the host serves diffs without revisions
   * (so clients don't offer inline review) and ignores `review.submit`.
   */
  review?: ReviewCoordinator
}

/**
 * Translate a validated RemoteCommand into HostSessionManager / adapter calls.
 * Pure with respect to transport: returns any host→relay messages to send back
 * immediately (e.g. a fresh sessions/projects snapshot). Live agent output
 * arrives asynchronously via the adapter event stream, not from here.
 *
 * This is the entire server-side authorization surface: only these command
 * types do anything, and session.create is validated (approved project +
 * installed harness) inside the manager. There is no arbitrary-path or
 * arbitrary-command escape hatch (CLAUDE.md §3, Beta §13.2).
 *
 * Session-scoped commands route to the harness that owns THAT session (#137);
 * an unknown sessionId or a full host throws a `SessionRejection`, which the
 * connection reports back as `command.rejected`.
 */
export async function handleCommand(
  manager: HostSessionManager,
  command: RemoteCommand,
  ctx: CommandContext = {},
): Promise<HostToRelay[]> {
  switch (command.type) {
    case "prompt.send": {
      const adapter = await manager.adapterForSession(command.sessionId)
      // #141: let the session's other viewers see who steered (redacted),
      // ordered before the agent's output.
      if (ctx.collab && ctx.commandId) {
        ctx.collab.echoPrompt(
          command.sessionId,
          command.text,
          ctx.senderId,
          ctx.commandId,
          command.viewerId,
        )
      }
      await adapter.sendPrompt(command.sessionId, command.text)
      return []
    }

    case "session.abort": {
      const adapter = await manager.adapterForSession(command.sessionId)
      // Settle pending approvals first so the UI never shows a stale prompt.
      ctx.approvals?.clearSession(command.sessionId)
      await adapter.abortSession(command.sessionId)
      return []
    }

    case "permission.respond": {
      // Unknown session → SessionRejection before anything else (#137).
      const adapter = await manager.adapterForSession(command.sessionId)
      // The broker checks the sender + that the id is pending on this session.
      if (ctx.approvals) {
        await ctx.approvals.respond(command, ctx.senderId)
        return []
      }
      await adapter.respondToPermission(
        command.sessionId,
        command.permissionId,
        command.response,
        command.feedback,
      )
      return []
    }

    case "session.close": {
      await manager.closeSession(command.sessionId)
      const sessions = await manager.listSessions()
      return [{ kind: "sessions.snapshot", sessions }]
    }

    case "session.create": {
      // Validated inside the manager (approved projectId + installed harness).
      // With checkpoints, create first, apply them, THEN send the first prompt —
      // so the very first run already pauses where the user asked.
      const withCheckpoints = command.checkpoints && ctx.approvals
      const session = await manager.createSession({
        projectId: command.projectId,
        harnessType: command.harnessType,
        ...(withCheckpoints ? {} : { initialPrompt: command.initialPrompt }),
        worktree: command.worktree,
      })
      if (withCheckpoints && command.checkpoints) {
        // New session, so there is nothing to bypass: no owner check needed.
        ctx.approvals?.setCheckpoints(session.id, command.checkpoints, ctx.senderId, {
          skipAuth: true,
        })
        if (command.initialPrompt?.trim()) {
          const adapter = await manager.adapterForSession(session.id)
          await adapter.sendPrompt(session.id, command.initialPrompt)
        }
      }
      const sessions = await manager.listSessions()
      return [{ kind: "sessions.snapshot", sessions }]
    }

    case "sessions.list": {
      const sessions = await manager.listSessions()
      return [{ kind: "sessions.snapshot", sessions }]
    }

    case "diff.request": {
      // Request/response: ask the adapter for the session's changed files and
      // return them as one diff.snapshot event. An adapter failure (no git, bad
      // session, …) comes back on the same event with `error` set, not as a throw
      // — the UI needs something to render either way.
      const adapter = await manager.adapterForSession(command.sessionId)
      // Worktree sessions (#138): the host diffs the session's own worktree
      // against its base commit — isolated from every other session.
      const wt = manager.worktreeDiff(command.sessionId)
      // #143: stamp each file's revision (what review anchors pin to) and
      // remember the diff so anchors can be checked + quoted later.
      const served = (files: ChangedFile[]) =>
        ctx.review ? ctx.review.rememberDiff(command.sessionId, files) : files
      if (wt) {
        const { branch, base } = wt
        const files = served(wt.files)
        return [{ kind: "event", event: { type: "diff.snapshot", files, branch, base } }]
      }
      try {
        const snapshot = await adapter.requestDiff(command.sessionId)
        const files = served(snapshot.files)
        return [{ kind: "event", event: { type: "diff.snapshot", files } }]
      } catch (err) {
        return [
          {
            kind: "event",
            event: { type: "diff.snapshot", files: [], error: (err as Error).message },
          },
        ]
      }
    }

    case "checkpoints.set": {
      const updated = ctx.approvals
        ? ctx.approvals.setCheckpoints(command.sessionId, command.checkpoints, ctx.senderId)
        : ({
            type: "checkpoints.updated",
            checkpoints: command.checkpoints,
            supported: false,
          } as const)
      return updated ? [{ kind: "event", event: updated }] : []
    }

    case "presence.update":
    case "presence.leave":
    case "comment.post":
    case "comments.list": {
      // Authorized, redacted and capped inside the hub; an older host (no hub)
      // drops these, and the UI treats silence as "not supported".
      const replies = ctx.collab?.handle(command, ctx.senderId, ctx.commandId) ?? []
      return replies.map((event) => ({ kind: "event", event }) as const)
    }

    case "review.submit": {
      // Unknown session → SessionRejection, like every session command.
      await manager.adapterForSession(command.sessionId)
      // Authorized, capped and applied atomically inside the coordinator; an
      // older host (no coordinator) drops it and the UI never offers it there.
      if (!ctx.review || !ctx.commandId) return []
      const events = await ctx.review.submit(command, ctx.senderId, ctx.commandId)
      return events.map((event) => ({ kind: "event", event }) as const)
    }

    case "projects.list": {
      const capabilities = await manager.capabilities()
      return [{ kind: "projects.snapshot", capabilities }]
    }
  }
}
