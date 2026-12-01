import { describe, expect, test } from "bun:test"
import { z } from "zod"
import {
  AgentEventSchema,
  ClientToRelayEnvelopeSchema,
  RemoteCommandSchema,
  createEnvelope,
  parseWith,
  serialize,
} from "./index.js"

/**
 * Frozen copies of the pre-#140 (v1) permission shapes, as an older client or
 * host would parse them. If any new wire shape stops parsing against these,
 * we've made a breaking change and §2 would require a protocolVersion bump.
 */
const V1PermissionRespond = z.object({
  type: z.literal("permission.respond"),
  sessionId: z.string(),
  permissionId: z.string(),
  response: z.enum(["allow", "deny"]),
})
const V1PermissionRequested = z.object({
  type: z.literal("permission.requested"),
  permissionId: z.string(),
  description: z.string(),
  tool: z.string().optional(),
  input: z.unknown().optional(),
})
const V1PermissionResolved = z.object({
  type: z.literal("permission.resolved"),
  permissionId: z.string(),
  response: z.enum(["allow", "deny"]),
})

describe("approval protocol (#140)", () => {
  test("legacy allow/deny respond still parses", () => {
    for (const response of ["allow", "deny"] as const) {
      const r = RemoteCommandSchema.safeParse({
        type: "permission.respond",
        sessionId: "s",
        permissionId: "p",
        response,
      })
      expect(r.success).toBe(true)
    }
  })

  test("deny + feedback parses and round-trips in an envelope", () => {
    const env = createEnvelope(
      {
        kind: "command" as const,
        command: {
          type: "permission.respond" as const,
          sessionId: "s",
          permissionId: "p",
          response: "deny" as const,
          feedback: "run only the unit tests",
        },
      },
      { deviceId: "d" },
    )
    const parsed = parseWith(ClientToRelayEnvelopeSchema, serialize(env))
    expect(parsed.ok).toBe(true)
    if (parsed.ok && parsed.value.message.kind === "command") {
      const cmd = parsed.value.message.command
      expect(cmd.type === "permission.respond" && cmd.feedback).toBe("run only the unit tests")
    }
  })

  test("feedback with allow is rejected", () => {
    const r = RemoteCommandSchema.safeParse({
      type: "permission.respond",
      sessionId: "s",
      permissionId: "p",
      response: "allow",
      feedback: "x",
    })
    expect(r.success).toBe(false)
  })

  test("empty / oversized feedback is rejected", () => {
    const base = { type: "permission.respond", sessionId: "s", permissionId: "p", response: "deny" }
    expect(RemoteCommandSchema.safeParse({ ...base, feedback: "   " }).success).toBe(false)
    expect(RemoteCommandSchema.safeParse({ ...base, feedback: "x".repeat(4001) }).success).toBe(
      false,
    )
  })

  test("there is no 'feedback' response value", () => {
    const r = RemoteCommandSchema.safeParse({
      type: "permission.respond",
      sessionId: "s",
      permissionId: "p",
      response: "feedback",
      feedback: "x",
    })
    expect(r.success).toBe(false)
  })

  test("checkpoints.set parses with defaults and bounds the timeout", () => {
    const ok = RemoteCommandSchema.safeParse({
      type: "checkpoints.set",
      sessionId: "s",
      checkpoints: { command: true },
    })
    expect(ok.success).toBe(true)
    if (ok.success && ok.data.type === "checkpoints.set") {
      expect(ok.data.checkpoints).toEqual({ plan: false, fileWrite: false, command: true })
    }
    const bad = RemoteCommandSchema.safeParse({
      type: "checkpoints.set",
      sessionId: "s",
      checkpoints: { timeoutMs: 5 },
    })
    expect(bad.success).toBe(false)
  })

  test("each action kind parses on permission.requested", () => {
    const actions = [
      { kind: "command", command: "bun test" },
      { kind: "file_edit", path: "a.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" },
      { kind: "plan", steps: ["read", "edit", "test"] },
      { kind: "other", summary: "fetch a url" },
    ]
    for (const action of actions) {
      const r = AgentEventSchema.safeParse({
        type: "permission.requested",
        permissionId: "p",
        description: "d",
        action,
        checkpoint: "command",
        expiresAt: 1,
      })
      expect(r.success).toBe(true)
    }
  })

  // ── backward compatibility with v1 peers ──────────────────────────────────

  test("a new deny+feedback respond is a plain deny to a v1 host", () => {
    const r = V1PermissionRespond.safeParse({
      type: "permission.respond",
      sessionId: "s",
      permissionId: "p",
      response: "deny",
      feedback: "do X instead",
    })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data).not.toHaveProperty("feedback")
  })

  test("rich permission.requested / resolved still parse for a v1 client", () => {
    expect(
      V1PermissionRequested.safeParse({
        type: "permission.requested",
        permissionId: "p",
        description: "Run: bun test",
        action: { kind: "command", command: "bun test" },
        checkpoint: "command",
        expiresAt: 123,
      }).success,
    ).toBe(true)
    expect(
      V1PermissionResolved.safeParse({
        type: "permission.resolved",
        permissionId: "p",
        response: "deny",
        feedback: "x",
        reason: "timeout",
      }).success,
    ).toBe(true)
  })
})
