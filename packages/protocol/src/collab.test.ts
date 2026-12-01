import { describe, expect, test } from "bun:test"
import { z } from "zod"
import {
  AgentEventSchema,
  ClientToRelayEnvelopeSchema,
  MAX_COMMENT_CHARS,
  RelayToClientEnvelopeSchema,
  RemoteCommandSchema,
  createEnvelope,
  parseWith,
  serialize,
} from "./index.js"

/**
 * Frozen pre-#141 view of the wire, as an older client/host parses it: a strict
 * discriminated union of known variants. New collab variants must be dropped
 * WHOLE by such a parser (no partial effect), and existing frames must still
 * parse — otherwise §2 would require a protocolVersion bump.
 */
const V1Command = z.discriminatedUnion("type", [
  z.object({ type: z.literal("prompt.send"), sessionId: z.string(), text: z.string().min(1) }),
  z.object({ type: z.literal("session.abort"), sessionId: z.string() }),
  z.object({ type: z.literal("sessions.list") }),
])
const V1Event = z.discriminatedUnion("type", [
  z.object({ type: z.literal("assistant.message"), text: z.string() }),
  z.object({ type: z.literal("agent.completed") }),
])

const comment = {
  id: "c_1",
  author: { userId: "u1", label: "dev@local" },
  text: "please keep the public API stable",
  anchor: { kind: "session" as const },
  toAgent: true,
  delivery: "queued" as const,
  createdAt: 1,
}

const newCommands = [
  { type: "presence.update", sessionId: "s", viewerId: "tab_1", state: "viewing" },
  { type: "presence.update", sessionId: "s", viewerId: "tab_1", state: "steering", label: "phone" },
  { type: "presence.leave", sessionId: "s", viewerId: "tab_1" },
  { type: "comment.post", sessionId: "s", viewerId: "tab_1", text: "hi", toAgent: true },
  {
    type: "comment.post",
    sessionId: "s",
    viewerId: "tab_1",
    text: "skip this step",
    anchor: { kind: "plan_step", permissionId: "perm_1", stepIndex: 2 },
  },
  { type: "comments.list", sessionId: "s" },
]

const newEvents = [
  {
    type: "presence.snapshot",
    members: [{ viewerId: "tab_1", userId: "u1", label: "dev", state: "viewing", since: 1 }],
  },
  { type: "comment.added", comment },
  { type: "comment.delivered", commentIds: ["c_1"] },
  { type: "comments.snapshot", comments: [comment] },
  { type: "prompt.echo", commandId: "m1", author: comment.author, text: "run tests" },
]

describe("collab protocol (#141)", () => {
  test("every new command round-trips in a client envelope", () => {
    for (const command of newCommands) {
      const env = createEnvelope({ kind: "command", command } as never, { deviceId: "d" })
      const parsed = parseWith(ClientToRelayEnvelopeSchema, serialize(env))
      expect(parsed.ok).toBe(true)
      if (parsed.ok && parsed.value.message.kind === "command") {
        expect(parsed.value.message.command.type).toBe(command.type as never)
      }
    }
  })

  test("every new event round-trips in a relay→client envelope", () => {
    for (const event of newEvents) {
      const env = createEnvelope({ kind: "event", event } as never, {
        deviceId: "h",
        sessionId: "s",
        sequence: 1,
      })
      const parsed = parseWith(RelayToClientEnvelopeSchema, serialize(env))
      expect(parsed.ok).toBe(true)
    }
  })

  test("comment.post defaults toAgent=false and anchor is optional", () => {
    const r = RemoteCommandSchema.safeParse({
      type: "comment.post",
      sessionId: "s",
      viewerId: "t",
      text: "  note  ",
    })
    expect(r.success).toBe(true)
    if (r.success && r.data.type === "comment.post") {
      expect(r.data.toAgent).toBe(false)
      expect(r.data.text).toBe("note")
      expect(r.data.anchor).toBeUndefined()
    }
  })

  test("caps: empty, oversized comment, long label and bad viewer ids are rejected", () => {
    const base = { type: "comment.post", sessionId: "s", viewerId: "t" }
    expect(RemoteCommandSchema.safeParse({ ...base, text: "   " }).success).toBe(false)
    expect(
      RemoteCommandSchema.safeParse({ ...base, text: "x".repeat(MAX_COMMENT_CHARS + 1) }).success,
    ).toBe(false)
    expect(
      RemoteCommandSchema.safeParse({ ...base, text: "x".repeat(MAX_COMMENT_CHARS) }).success,
    ).toBe(true)
    expect(
      RemoteCommandSchema.safeParse({ ...base, text: "x", label: "l".repeat(65) }).success,
    ).toBe(false)
    for (const viewerId of ["", "a b", "x".repeat(65), "../../etc"]) {
      expect(RemoteCommandSchema.safeParse({ ...base, viewerId, text: "x" }).success).toBe(false)
    }
    expect(
      RemoteCommandSchema.safeParse({
        ...base,
        text: "x",
        anchor: { kind: "plan_step", permissionId: "p", stepIndex: -1 },
      }).success,
    ).toBe(false)
  })

  test("presence state is closed (no arbitrary states)", () => {
    const r = RemoteCommandSchema.safeParse({
      type: "presence.update",
      sessionId: "s",
      viewerId: "t",
      state: "admin",
    })
    expect(r.success).toBe(false)
  })

  // ── backward compatibility with pre-#141 peers ─────────────────────────────

  test("an old parser drops every new command and event whole", () => {
    for (const c of newCommands) expect(V1Command.safeParse(c).success).toBe(false)
    for (const e of newEvents) expect(V1Event.safeParse(e).success).toBe(false)
  })

  test("existing frames are unchanged for old peers", () => {
    const prompt = { type: "prompt.send", sessionId: "s", text: "go" }
    expect(V1Command.safeParse(prompt).success).toBe(true)
    expect(RemoteCommandSchema.safeParse(prompt).success).toBe(true)
    // The new optional viewerId is stripped by an old host, not rejected.
    const withViewer = V1Command.safeParse({ ...prompt, viewerId: "tab_1" })
    expect(withViewer.success && !("viewerId" in withViewer.data)).toBe(true)
    for (const e of [{ type: "assistant.message", text: "hi" }, { type: "agent.completed" }]) {
      expect(V1Event.safeParse(e).success).toBe(true)
      expect(AgentEventSchema.safeParse(e).success).toBe(true)
    }
  })
})
