import type {
  AgentEvent,
  AgentSession,
  ApprovalAction,
  ChangedFile,
  CheckpointConfig,
  CheckpointKind,
  DiffSnapshot,
} from "@openremote/protocol"
import { newId } from "@openremote/protocol"
import { EventQueue } from "./event-queue.js"
import type { HarnessAdapter, SessionEvent } from "./types.js"

/** A believable 2-file change set returned by `requestDiff` unless reseeded. */
const DEFAULT_MOCK_DIFF: ChangedFile[] = [
  {
    path: "src/auth.ts",
    status: "modified",
    patch: [
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -1,3 +1,4 @@",
      " export function auth() {",
      "-  return false",
      "+  // TODO: real check",
      "+  return true",
      " }",
      "",
    ].join("\n"),
    additions: 2,
    deletions: 1,
  },
  {
    path: "NOTES.md",
    status: "added",
    patch: ["--- /dev/null", "+++ b/NOTES.md", "@@ -0,0 +1,1 @@", "+scratch notes", ""].join("\n"),
    additions: 1,
    deletions: 0,
  },
]

/**
 * A deterministic, model-free HarnessAdapter used to build and test the whole
 * vertical slice without OpenCode. It scripts a believable agent run:
 *   prompt → deltas → tool.start/complete → (optional permission) → message → done
 *
 * Behavior is controlled by keywords in the prompt so tests can drive specific
 * paths:
 *   - contains "permission" → emits a permission.requested and waits for a reply
 *   - contains "edit"       → performs an edit of src/auth.ts
 *   - contains "test"       → runs `bun test` (a command)
 *   - contains "secret"     → the command carries a fake token (redaction demo)
 *   - contains "fail"       → emits agent.failed
 *   - contains "crash"      → the (simulated) agent process dies mid-run
 *   - contains review comments (#143) → the reply quotes the first file:line and comment
 *
 * Checkpoints (#140, via setCheckpoints) pause with a structured approval:
 *   - plan      → before any tool, with the step list
 *   - fileWrite → before the edit, with its diff
 *   - command   → before the command, with the command line
 * A deny ends the run; the host routes any feedback into the next turn.
 *
 * Everything is timed with small delays so the UI shows a live stream.
 */
export class MockAgentAdapter implements HarnessAdapter {
  readonly id: string
  readonly displayName: string
  /** @deprecated use `id` */
  readonly name: string

  /** The mock harness is always "installed". */
  isInstalled(): Promise<boolean> {
    return Promise.resolve(true)
  }

  private readonly queue = new EventQueue<SessionEvent>()
  private readonly sessions = new Map<string, AgentSession>()
  private readonly aborters = new Map<string, AbortController>()
  private readonly pendingPermissions = new Map<string, (r: "allow" | "deny") => void>()
  private readonly checkpoints = new Map<string, CheckpointConfig>()
  /** Every prompt received, in order (lets tests see feedback arrive as a turn). */
  readonly prompts: Array<{ sessionId: string; text: string }> = []
  private readonly stepMs: number

  /** Diff returned by requestDiff(); overridable via seedDiff/seedDiffError. */
  private diffFiles: ChangedFile[] = DEFAULT_MOCK_DIFF
  private diffError: string | null = null

  /**
   * `id` lets tests register two mock harnesses side by side (multi-adapter
   * host); it defaults to "mock".
   */
  constructor(opts: { stepMs?: number; seedSession?: boolean; id?: string } = {}) {
    this.id = opts.id ?? "mock"
    this.name = this.id
    this.displayName = opts.id ? `Mock (${opts.id})` : "Mock"
    this.stepMs = opts.stepMs ?? 350
    if (opts.seedSession ?? true) {
      const seed: AgentSession = {
        id: "mock-session-1",
        title: "my-project",
        projectPath: "/Users/you/code/my-project",
        model: "Mock / OpenRemote",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      this.sessions.set(seed.id, seed)
    }
  }

  async start(): Promise<void> {
    // Nothing to connect to.
  }

  async listSessions(): Promise<AgentSession[]> {
    return [...this.sessions.values()]
  }

  async createSession(projectPath: string): Promise<AgentSession> {
    const session: AgentSession = {
      id: `mock-${newId().slice(0, 8)}`,
      title: projectPath.split("/").filter(Boolean).pop() ?? "new-session",
      projectPath,
      model: "Mock / OpenRemote",
      status: "idle",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    this.sessions.set(session.id, session)
    this.emit(session.id, { type: "session.started", sessionId: session.id })
    return session
  }

  async sendPrompt(sessionId: string, text: string): Promise<void> {
    if (!this.sessions.has(sessionId)) {
      // Autovivify so the UI can prompt sessions created out-of-band in tests.
      this.sessions.set(sessionId, {
        id: sessionId,
        title: "session",
        model: "Mock / OpenRemote",
        status: "idle",
      })
    }
    this.prompts.push({ sessionId, text })
    // Run the scripted response without blocking the command handler.
    void this.runScript(sessionId, text)
  }

  async abortSession(sessionId: string): Promise<void> {
    this.aborters.get(sessionId)?.abort()
  }

  /** Stop the session's run (rejecting any pending permission) and forget it. */
  async closeSession(sessionId: string): Promise<void> {
    this.aborters.get(sessionId)?.abort()
    this.aborters.delete(sessionId)
    this.sessions.delete(sessionId)
  }

  /** Whether a run is in flight for this session (tests: proves cleanup). */
  isRunning(sessionId: string): boolean {
    return this.aborters.has(sessionId)
  }

  /** Seed the fixed diff `requestDiff` returns (used by tests + smoke). */
  seedDiff(files: ChangedFile[]): void {
    this.diffFiles = files
    this.diffError = null
  }

  /** Make the next requestDiff() reject, to exercise the host's error path. */
  seedDiffError(message: string): void {
    this.diffError = message
  }

  async requestDiff(_sessionId: string): Promise<DiffSnapshot> {
    if (this.diffError) throw new Error(this.diffError)
    return { files: this.diffFiles }
  }

  async respondToPermission(
    sessionId: string,
    permissionId: string,
    response: "allow" | "deny",
    _feedback?: string,
  ): Promise<void> {
    const resolver = this.pendingPermissions.get(permissionId)
    if (resolver) {
      this.pendingPermissions.delete(permissionId)
      this.emit(sessionId, { type: "permission.resolved", permissionId, response })
      resolver(response)
    }
  }

  setCheckpoints(sessionId: string, checkpoints: CheckpointConfig): void {
    this.checkpoints.set(sessionId, checkpoints)
  }

  events(): AsyncIterable<SessionEvent> {
    return this.queue
  }

  async stop(): Promise<void> {
    for (const ac of this.aborters.values()) ac.abort()
    this.queue.close()
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private emit(sessionId: string, event: SessionEvent["event"]): void {
    this.queue.push({ sessionId, event })
  }

  private setStatus(sessionId: string, status: AgentSession["status"]): void {
    const s = this.sessions.get(sessionId)
    if (s) s.status = status
  }

  private async runScript(sessionId: string, prompt: string): Promise<void> {
    const ac = new AbortController()
    this.aborters.set(sessionId, ac)
    this.setStatus(sessionId, "running")

    try {
      if (this.checkpoints.get(sessionId)?.plan) {
        const ok = await this.gate(sessionId, ac.signal, {
          description: "Approve plan before execution",
          action: { kind: "plan", steps: this.planFor(prompt) },
          checkpoint: "plan",
        })
        if (!ok) return this.declined(sessionId, ac.signal, "Okay — I won't follow that plan.")
      }

      await this.delay(ac.signal)
      const readCallId = `call-${newId().slice(0, 8)}`
      this.emit(sessionId, {
        type: "tool.started",
        tool: "read",
        callId: readCallId,
        input: { path: "README.md" },
      })
      await this.delay(ac.signal)
      this.emit(sessionId, {
        type: "tool.completed",
        tool: "read",
        callId: readCallId,
        output: "# my-project\nA sample repository.",
      })
      this.emit(sessionId, { type: "file.changed", path: "README.md" })

      await this.delay(ac.signal)
      const grepCallId = `call-${newId().slice(0, 8)}`
      this.emit(sessionId, {
        type: "tool.started",
        tool: "grep",
        callId: grepCallId,
        input: { pattern: "auth" },
      })
      await this.delay(ac.signal)
      this.emit(sessionId, {
        type: "tool.completed",
        tool: "grep",
        callId: grepCallId,
        output: "src/auth.ts:12",
      })

      for (const chunk of ["I inspected ", "the repository ", "and here is ", "what it does…"]) {
        await this.delay(ac.signal)
        this.emit(sessionId, { type: "assistant.delta", text: chunk })
      }

      const wantsEdit = /edit/i.test(prompt)
      const wantsCommand = /permission|test/i.test(prompt)
      const cp = this.checkpoints.get(sessionId)

      if (wantsEdit) {
        const patch = DEFAULT_MOCK_DIFF[0]?.patch ?? ""
        const action: ApprovalAction = { kind: "file_edit", path: "src/auth.ts", diff: patch }
        if (cp?.fileWrite) {
          const ok = await this.gate(sessionId, ac.signal, {
            description: "Edit src/auth.ts",
            tool: "edit",
            action,
            checkpoint: "file_write",
          })
          if (!ok) return this.declined(sessionId, ac.signal, "I won't make that edit.")
        }
        const editCallId = `call-${newId().slice(0, 8)}`
        this.emit(sessionId, {
          type: "tool.started",
          tool: "edit",
          callId: editCallId,
          input: { path: "src/auth.ts" },
        })
        await this.delay(ac.signal)
        this.emit(sessionId, { type: "tool.completed", tool: "edit", callId: editCallId })
        this.emit(sessionId, { type: "file.changed", path: "src/auth.ts" })
      }

      if (wantsCommand) {
        const command = /secret/i.test(prompt)
          ? "GITHUB_TOKEN=ghp_mockMockMockMockMockMockMockMock1234 bun test"
          : "bun test"
        // Legacy keyword path keeps its old shape (no checkpoint), now with an action.
        if (cp?.command || /permission/i.test(prompt)) {
          const ok = await this.gate(sessionId, ac.signal, {
            description: `Run: ${command}`,
            tool: "bash",
            input: { command },
            action: { kind: "command", command },
            ...(cp?.command ? { checkpoint: "command" as const } : {}),
          })
          if (!ok) return this.declined(sessionId, ac.signal, "Understood — I won't run the tests.")
        }
        await this.delay(ac.signal)
        this.emit(sessionId, { type: "terminal.output", text: "✓ 10 pass, 0 fail" })
      }

      if (/crash/i.test(prompt)) {
        // Simulates the agent subprocess dying mid-run (e.g. OOM-killed): the
        // run ends abruptly with a failure and no assistant message.
        this.emit(sessionId, {
          type: "agent.failed",
          error: "agent process exited unexpectedly (simulated crash, exit 137)",
        })
        this.setStatus(sessionId, "error")
        return
      }

      if (/fail/i.test(prompt)) {
        this.emit(sessionId, {
          type: "agent.failed",
          error: "Simulated failure (prompt contained 'fail').",
        })
        this.setStatus(sessionId, "error")
        return
      }

      await this.delay(ac.signal)
      const review = reviewQuote(prompt)
      this.emit(sessionId, {
        type: "assistant.message",
        text: review
          ? `Addressing your review comment on ${review.at}: "${review.comment}" — updating it now.`
          : `This project is a sample repository. You asked: "${prompt}".`,
      })
      this.finish(sessionId)
    } catch (err) {
      if (ac.signal.aborted) {
        this.emit(sessionId, { type: "assistant.message", text: "⏹ Run stopped." })
        this.emit(sessionId, { type: "agent.completed" })
        this.setStatus(sessionId, "idle")
      } else {
        this.emit(sessionId, { type: "agent.failed", error: (err as Error).message })
        this.setStatus(sessionId, "error")
      }
    } finally {
      this.aborters.delete(sessionId)
    }
  }

  /** The steps the scripted run will take for this prompt. */
  private planFor(prompt: string): string[] {
    const steps = ["Read README.md", "Search the code for auth"]
    if (/edit/i.test(prompt)) steps.push("Edit src/auth.ts")
    if (/permission|test/i.test(prompt)) steps.push("Run bun test")
    return steps
  }

  /**
   * Pause for approval: emit agent.waiting + a structured permission.requested
   * and wait for the answer. Resolves true on allow, false on deny.
   */
  private async gate(
    sessionId: string,
    signal: AbortSignal,
    req: {
      description: string
      tool?: string
      input?: unknown
      action: ApprovalAction
      checkpoint?: CheckpointKind
    },
  ): Promise<boolean> {
    const permissionId = `perm-${newId().slice(0, 8)}`
    this.setStatus(sessionId, "waiting")
    this.emit(sessionId, { type: "agent.waiting" })
    const event: AgentEvent = { type: "permission.requested", permissionId, ...req }
    this.emit(sessionId, event)
    const decision = await this.waitForPermission(permissionId, signal)
    this.setStatus(sessionId, "running")
    return decision === "allow"
  }

  /** End the run politely after a deny. */
  private async declined(sessionId: string, signal: AbortSignal, text: string): Promise<void> {
    await this.delay(signal)
    this.emit(sessionId, { type: "assistant.message", text })
    this.finish(sessionId)
  }

  private finish(sessionId: string): void {
    this.emit(sessionId, { type: "agent.completed" })
    this.setStatus(sessionId, "idle")
  }

  private delay(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error("aborted"))
      const t = setTimeout(resolve, this.stepMs)
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(t)
          reject(new Error("aborted"))
        },
        { once: true },
      )
    })
  }

  private waitForPermission(permissionId: string, signal: AbortSignal): Promise<"allow" | "deny"> {
    return new Promise((resolve, reject) => {
      this.pendingPermissions.set(permissionId, resolve)
      signal.addEventListener(
        "abort",
        () => {
          this.pendingPermissions.delete(permissionId)
          reject(new Error("aborted"))
        },
        { once: true },
      )
    })
  }
}

/**
 * The first inline review comment in a follow-up prompt (#143): the
 * `path:line` it is anchored on and its body — lets tests and the local demo
 * show the agent "quoting" the review it received.
 */
function reviewQuote(prompt: string): { at: string; comment: string } | undefined {
  const lines = prompt.split("\n")
  const i = lines.findIndex((l) => /^- .*, on \S+:\d+ /.test(l))
  if (i < 0) return undefined
  const at = /, on (\S+:\d+) /.exec(lines[i] ?? "")?.[1]
  const body = lines
    .slice(i + 1)
    .find((l) => l.startsWith("    ") && !l.trimStart().startsWith(">") && !l.includes("[stale"))
  return at && body ? { at, comment: body.trim() } : undefined
}
