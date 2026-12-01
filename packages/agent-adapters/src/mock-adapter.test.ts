import { describe, expect, test } from "bun:test"
import type { AgentEvent } from "@openremote/protocol"
import { MockAgentAdapter } from "./mock-adapter.js"
import type { SessionEvent } from "./types.js"

/** Collect events until a predicate is satisfied or a timeout elapses. */
async function collectUntil(
  adapter: MockAgentAdapter,
  done: (types: AgentEvent["type"][]) => boolean,
  timeoutMs = 4000,
): Promise<SessionEvent[]> {
  const collected: SessionEvent[] = []
  const iterator = adapter.events()[Symbol.asyncIterator]()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const next = await Promise.race([
      iterator.next(),
      new Promise<null>((r) => setTimeout(() => r(null), deadline - Date.now())),
    ])
    if (!next || next.done) break
    collected.push(next.value)
    if (done(collected.map((c) => c.event.type))) break
  }
  return collected
}

describe("MockAgentAdapter", () => {
  test("exposes HarnessAdapter identity (id/displayName/name) and isInstalled", async () => {
    const a = new MockAgentAdapter({ seedSession: false })
    expect(a.id).toBe("mock")
    expect(a.displayName).toBe("Mock")
    expect(a.name).toBe("mock") // deprecated alias still present
    expect(await a.isInstalled()).toBe(true)
    await a.stop()
  })

  test("seeds a session and lists it", async () => {
    const a = new MockAgentAdapter({ seedSession: true })
    const sessions = await a.listSessions()
    expect(sessions.length).toBe(1)
    expect(sessions[0]?.title).toBe("my-project")
    await a.stop()
  })

  test("createSession emits session.started", async () => {
    const a = new MockAgentAdapter({ seedSession: false, stepMs: 5 })
    const collected = collectUntil(a, (t) => t.includes("session.started"))
    const s = await a.createSession("/tmp/demo")
    expect(s.projectPath).toBe("/tmp/demo")
    const events = await collected
    expect(events.some((e) => e.event.type === "session.started")).toBe(true)
    await a.stop()
  })

  test("a normal prompt streams deltas, tools, message, completion", async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 5 })
    const collected = collectUntil(a, (t) => t.includes("agent.completed"))
    await a.sendPrompt("mock-session-1", "Inspect this repository and tell me what it does.")
    const types = (await collected).map((e) => e.event.type)
    expect(types).toContain("tool.started")
    expect(types).toContain("tool.completed")
    expect(types).toContain("assistant.delta")
    expect(types).toContain("assistant.message")
    expect(types).toContain("agent.completed")
    await a.stop()
  })

  test("prompt with 'permission' pauses and resumes on allow", async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 5 })
    // Watch for the permission request first.
    const untilPermission = collectUntil(a, (t) => t.includes("permission.requested"))
    await a.sendPrompt("mock-session-1", "please ask permission before running tests")
    const pre = await untilPermission
    const req = pre.find((e) => e.event.type === "permission.requested")
    expect(req).toBeDefined()
    const permissionId =
      req && req.event.type === "permission.requested" ? req.event.permissionId : ""
    expect(permissionId).not.toBe("")

    // Now allow and confirm the run completes with terminal output.
    const untilDone = collectUntil(a, (t) => t.includes("agent.completed"))
    await a.respondToPermission("mock-session-1", permissionId, "allow")
    const post = (await untilDone).map((e) => e.event.type)
    expect(post).toContain("permission.resolved")
    expect(post).toContain("terminal.output")
    expect(post).toContain("agent.completed")
    await a.stop()
  })

  test("requestDiff returns a fixed 2-file snapshot by default", async () => {
    const a = new MockAgentAdapter({ seedSession: true })
    const snap = await a.requestDiff("mock-session-1")
    expect(snap.files.map((f) => [f.path, f.status])).toEqual([
      ["src/auth.ts", "modified"],
      ["NOTES.md", "added"],
    ])
    await a.stop()
  })

  test("seedDiff overrides the snapshot; seedDiffError makes requestDiff reject", async () => {
    const a = new MockAgentAdapter({ seedSession: true })
    a.seedDiff([{ path: "x.ts", status: "deleted", patch: "-gone\n", additions: 0, deletions: 1 }])
    expect((await a.requestDiff("s")).files[0]?.path).toBe("x.ts")

    a.seedDiffError("git not installed")
    await expect(a.requestDiff("s")).rejects.toThrow(/git not installed/)
    await a.stop()
  })

  test("abort stops the run", async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 60 })
    const collected = collectUntil(a, (t) => t.includes("agent.completed"))
    await a.sendPrompt("mock-session-1", "long task")
    await new Promise((r) => setTimeout(r, 80))
    await a.abortSession("mock-session-1")
    const types = (await collected).map((e) => e.event.type)
    expect(types).toContain("agent.completed")
    await a.stop()
  })

  test("closeSession stops only that session's run and forgets it (#137)", async () => {
    const a = new MockAgentAdapter({ seedSession: false, stepMs: 30 })
    const s1 = await a.createSession("/tmp/one")
    const s2 = await a.createSession("/tmp/two")
    await a.sendPrompt(s1.id, "long task")
    await a.sendPrompt(s2.id, "long task")
    await new Promise((r) => setTimeout(r, 40))
    await a.closeSession(s1.id)
    expect(a.isRunning(s1.id)).toBe(false)
    expect(a.isRunning(s2.id)).toBe(true)
    expect((await a.listSessions()).map((s) => s.id)).toEqual([s2.id])
    await a.stop()
  })

  test('"crash" in the prompt simulates the agent process dying mid-run', async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 5 })
    const collected = collectUntil(a, (t) => t.includes("agent.failed"))
    await a.sendPrompt("mock-session-1", "please crash")
    const events = await collected
    const failed = events.find((e) => e.event.type === "agent.failed")
    expect(JSON.stringify(failed?.event)).toContain("crash")
    expect(events.some((e) => e.event.type === "assistant.message")).toBe(false)
    expect((await a.listSessions())[0]?.status).toBe("error")
    await a.stop()
  })

  test("id override lets two mock harnesses coexist", () => {
    const a = new MockAgentAdapter({ id: "mock-2" })
    expect(a.id).toBe("mock-2")
    expect(a.name).toBe("mock-2")
  })
})

describe("MockAgentAdapter checkpoints (#140)", () => {
  const OFF = { plan: false, fileWrite: false, command: false }
  const S = "mock-session-1"

  /** Run a prompt to its first approval; return the request + events before it. */
  async function untilApproval(a: MockAgentAdapter, prompt: string) {
    const pending = collectUntil(a, (t) => t.includes("permission.requested"))
    await a.sendPrompt(S, prompt)
    const pre = await pending
    const req = pre.find((e) => e.event.type === "permission.requested")?.event
    if (req?.type !== "permission.requested") throw new Error("no approval requested")
    return { req, pre: pre.map((e) => e.event) }
  }

  test("no checkpoints → an edit + test run never pauses", async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 2 })
    a.setCheckpoints(S, OFF)
    const done = collectUntil(a, (t) => t.includes("agent.completed"))
    await a.sendPrompt(S, "edit auth and run the test suite")
    const types = (await done).map((e) => e.event.type)
    expect(types).not.toContain("permission.requested")
    expect(types).toContain("file.changed")
    expect(types).toContain("terminal.output")
    await a.stop()
  })

  test("plan checkpoint pauses before ANY tool, with the step list", async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 2 })
    a.setCheckpoints(S, { ...OFF, plan: true })
    const { req, pre } = await untilApproval(a, "edit auth and run tests")
    expect(req.checkpoint).toBe("plan")
    expect(req.action).toEqual({
      kind: "plan",
      steps: ["Read README.md", "Search the code for auth", "Edit src/auth.ts", "Run bun test"],
    })
    expect(pre.some((e) => e.type === "tool.started")).toBe(false)
    const done = collectUntil(a, (t) => t.includes("agent.completed"))
    await a.respondToPermission(S, req.permissionId, "allow")
    expect((await done).map((e) => e.event.type)).toContain("tool.started")
    await a.stop()
  })

  test("fileWrite checkpoint pauses before the edit with its diff; deny skips it", async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 2 })
    a.setCheckpoints(S, { ...OFF, fileWrite: true })
    const { req, pre } = await untilApproval(a, "edit auth")
    expect(req.checkpoint).toBe("file_write")
    expect(req.action?.kind).toBe("file_edit")
    if (req.action?.kind === "file_edit") {
      expect(req.action.path).toBe("src/auth.ts")
      expect(req.action.diff).toContain("+  return true")
    }
    expect(pre.some((e) => e.type === "tool.started" && e.tool === "edit")).toBe(false)
    const done = collectUntil(a, (t) => t.includes("agent.completed"))
    await a.respondToPermission(S, req.permissionId, "deny", "keep returning false")
    const post = (await done).map((e) => e.event)
    expect(post.some((e) => e.type === "tool.started" && e.tool === "edit")).toBe(false)
    expect(post.some((e) => e.type === "file.changed")).toBe(false)
    await a.stop()
  })

  test("command checkpoint pauses before the command; allow runs it", async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 2 })
    a.setCheckpoints(S, { ...OFF, command: true })
    const { req, pre } = await untilApproval(a, "run the tests")
    expect(req.checkpoint).toBe("command")
    expect(req.action).toEqual({ kind: "command", command: "bun test" })
    expect(pre.some((e) => e.type === "terminal.output")).toBe(false)
    const done = collectUntil(a, (t) => t.includes("agent.completed"))
    await a.respondToPermission(S, req.permissionId, "allow")
    expect((await done).map((e) => e.event.type)).toContain("terminal.output")
    await a.stop()
  })

  test("checkpoints are per session", async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 2 })
    a.setCheckpoints("other-session", { ...OFF, command: true })
    const done = collectUntil(a, (t) => t.includes("agent.completed"))
    await a.sendPrompt(S, "run the tests")
    expect((await done).map((e) => e.event.type)).not.toContain("permission.requested")
    await a.stop()
  })

  test("records every prompt it receives", async () => {
    const a = new MockAgentAdapter({ seedSession: true, stepMs: 2 })
    await a.sendPrompt(S, "hello")
    expect(a.prompts).toEqual([{ sessionId: S, text: "hello" }])
    await a.stop()
  })
})
