import { describe, expect, test } from "bun:test"
import { type HostToRelay, createEnvelope, serialize } from "@openremote/protocol"
import { RelayClient } from "./relay-client"

/** Feed a host message straight into the client's inbound path (no transport). */
function feed(client: RelayClient, message: HostToRelay, sessionId?: string): void {
  const env = createEnvelope(message, { deviceId: "host", ...(sessionId ? { sessionId } : {}) })
  ;(client as unknown as { onMessage: (raw: string) => void }).onMessage(serialize(env))
}

const session = (id: string) => ({ id, title: id, status: "idle" as const })

describe("RelayClient — parallel sessions (#137)", () => {
  test("events for different sessions land in their own timelines", () => {
    const c = new RelayClient({ kind: "ws", relayUrl: "ws://unused" })
    feed(c, { kind: "sessions.snapshot", sessions: [session("a"), session("b"), session("c")] })
    feed(c, { kind: "event", event: { type: "tool.started", tool: "read" } }, "a")
    feed(c, { kind: "event", event: { type: "assistant.message", text: "from b" } }, "b")
    feed(c, { kind: "event", event: { type: "tool.started", tool: "grep" } }, "a")
    const s = c.getSnapshot()
    expect(s.timelines.a?.length).toBe(2)
    expect(s.timelines.b?.length).toBe(1)
    expect(s.timelines.c).toBeUndefined()
  })

  test("a session dropped from the snapshot has its state pruned; others kept", () => {
    const c = new RelayClient({ kind: "ws", relayUrl: "ws://unused" })
    feed(c, { kind: "sessions.snapshot", sessions: [session("a"), session("b")] })
    feed(c, { kind: "event", event: { type: "tool.started", tool: "read" } }, "a")
    feed(c, { kind: "event", event: { type: "tool.started", tool: "read" } }, "b")
    feed(c, { kind: "sessions.snapshot", sessions: [session("b")] })
    const s = c.getSnapshot()
    expect(s.sessions.map((x) => x.id)).toEqual(["b"])
    expect(s.timelines.a).toBeUndefined()
    expect(s.timelines.b?.length).toBe(1)
  })

  test("command.rejected is surfaced for the UI", () => {
    const c = new RelayClient({ kind: "ws", relayUrl: "ws://unused" })
    feed(c, {
      kind: "command.rejected",
      command: "session.create",
      reason: "limit",
      message: "this host is at its limit of 3 concurrent sessions — end one first",
    })
    const r = c.getSnapshot().rejection
    expect(r?.reason).toBe("limit")
    expect(r?.command).toBe("session.create")
    expect(r?.message).toContain("limit of 3")
  })
})

describe("RelayClient — worktrees (#138)", () => {
  test("a kept dirty worktree is surfaced; a removed one is not", () => {
    const c = new RelayClient({ kind: "ws", relayUrl: "ws://unused" })
    feed(c, { kind: "session.closed", sessionId: "a", worktree: "removed", message: "ok" })
    expect(c.getSnapshot().keptWorktree).toBeNull()
    feed(c, {
      kind: "session.closed",
      sessionId: "b",
      branch: "roamux/s-1a2b3c4d",
      worktree: "kept",
      uncommittedFiles: 2,
      message: "kept on roamux/s-1a2b3c4d",
    })
    expect(c.getSnapshot().keptWorktree?.branch).toBe("roamux/s-1a2b3c4d")
  })

  test("diff.snapshot keeps the branch and base per session", () => {
    const c = new RelayClient({ kind: "ws", relayUrl: "ws://unused" })
    feed(c, { kind: "sessions.snapshot", sessions: [session("a")] })
    feed(
      c,
      {
        kind: "event",
        event: { type: "diff.snapshot", files: [], branch: "roamux/s-1", base: "main@abc1234" },
      },
      "a",
    )
    expect(c.getSnapshot().diffs.a?.branch).toBe("roamux/s-1")
    expect(c.getSnapshot().diffs.a?.base).toBe("main@abc1234")
  })
})

describe("RelayClient — review (#143)", () => {
  test("diff revisions and appended diff-line comments survive the inbound parse", () => {
    const c = new RelayClient({ kind: "ws", relayUrl: "ws://unused" })
    feed(c, { kind: "sessions.snapshot", sessions: [session("a")] })
    const file = {
      path: "src/auth.ts",
      status: "modified" as const,
      patch: "",
      additions: 0,
      deletions: 0,
    }
    feed(
      c,
      { kind: "event", event: { type: "diff.snapshot", files: [{ ...file, revision: "r1" }] } },
      "a",
    )
    expect(c.getSnapshot().diffs.a?.files[0]?.revision).toBe("r1")
    const inline = {
      id: "c_1",
      author: { userId: "u1", label: "dev" },
      text: "why?",
      anchor: {
        kind: "diff_line" as const,
        path: "src/auth.ts",
        line: 3,
        side: "new" as const,
        revision: "r1",
      },
      toAgent: true,
      delivery: "queued" as const,
      createdAt: 1,
    }
    feed(c, { kind: "event", event: { type: "comments.snapshot", comments: [] } }, "a")
    feed(
      c,
      { kind: "event", event: { type: "comments.snapshot", comments: [inline], append: true } },
      "a",
    )
    expect(c.getSnapshot().comments.a?.map((x) => x.id)).toEqual(["c_1"])
  })
})
