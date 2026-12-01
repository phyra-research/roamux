import type { HostToRelay, RemoteCommand } from "@openremote/protocol"
import type { HostSessionManager } from "./host-session-manager.js"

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
): Promise<HostToRelay[]> {
  switch (command.type) {
    case "prompt.send": {
      const adapter = await manager.adapterForSession(command.sessionId)
      await adapter.sendPrompt(command.sessionId, command.text)
      return []
    }

    case "session.abort": {
      const adapter = await manager.adapterForSession(command.sessionId)
      await adapter.abortSession(command.sessionId)
      return []
    }

    case "permission.respond": {
      const adapter = await manager.adapterForSession(command.sessionId)
      await adapter.respondToPermission(command.sessionId, command.permissionId, command.response)
      return []
    }

    case "session.close": {
      await manager.closeSession(command.sessionId)
      const sessions = await manager.listSessions()
      return [{ kind: "sessions.snapshot", sessions }]
    }

    case "session.create": {
      // Validated inside the manager (approved projectId + installed harness).
      await manager.createSession({
        projectId: command.projectId,
        harnessType: command.harnessType,
        initialPrompt: command.initialPrompt,
        worktree: command.worktree,
      })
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
      if (wt) {
        const { files, branch, base } = wt
        return [{ kind: "event", event: { type: "diff.snapshot", files, branch, base } }]
      }
      try {
        const snapshot = await adapter.requestDiff(command.sessionId)
        return [{ kind: "event", event: { type: "diff.snapshot", files: snapshot.files } }]
      } catch (err) {
        return [
          {
            kind: "event",
            event: { type: "diff.snapshot", files: [], error: (err as Error).message },
          },
        ]
      }
    }

    case "projects.list": {
      const capabilities = await manager.capabilities()
      return [{ kind: "projects.snapshot", capabilities }]
    }
  }
}
