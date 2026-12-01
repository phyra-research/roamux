import { describe, expect, test } from "bun:test"
import { MockAgentAdapter } from "@openremote/agent-adapters"
import type { AgentEvent } from "@openremote/protocol"
import {
  ApprovalBroker,
  type ApprovalPolicy,
  approvalPolicyFor,
  authorizeApprover,
  feedbackPrompt,
  isLoopbackUrl,
} from "./approval-broker.js"
import { REDACTED, createRedactor } from "./redact.js"

/** MockAgentAdapter that records what the host tells it without running a script. */
class SpyAdapter extends MockAgentAdapter {
  answers: Array<{ id: string; response: string; feedback?: string }> = []
  override async sendPrompt(sessionId: string, text: string): Promise<void> {
    this.prompts.push({ sessionId, text })
  }
  override async respondToPermission(
    _s: string,
    id: string,
    response: "allow" | "deny",
    feedback?: string,
  ): Promise<void> {
    this.answers.push({ id, response, ...(feedback ? { feedback } : {}) })
  }
}

function setup(policy: ApprovalPolicy = { kind: "local" }, timeoutMs = 60_000) {
  const adapter = new SpyAdapter({ seedSession: false, stepMs: 1 })
  const emitted: Array<{ sessionId: string; event: AgentEvent }> = []
  const broker = new ApprovalBroker({
    resolveAdapter: () => adapter,
    emit: (sessionId, event) => emitted.push({ sessionId, event }),
    policy,
    redactor: createRedactor(["host-secret-value"]),
    defaultTimeoutMs: timeoutMs,
  })
  return { adapter, emitted, broker }
}

const REQ: AgentEvent = {
  type: "permission.requested",
  permissionId: "p1",
  description: "Run: GITHUB_TOKEN=abc12345 gh pr list",
  tool: "bash",
  input: { command: "GITHUB_TOKEN=abc12345 gh pr list", env: { API_KEY: "zzz" } },
  action: { kind: "command", command: "GITHUB_TOKEN=abc12345 gh pr list" },
  checkpoint: "command",
}

const resolved = (emitted: Array<{ event: AgentEvent }>) =>
  emitted.map((e) => e.event).filter((e) => e.type === "permission.resolved")

const tick = () => new Promise((r) => setTimeout(r, 5))

describe("ApprovalBroker — responses", () => {
  test("approve: one resolved(allow, user) and the adapter is told", async () => {
    const { broker, emitted, adapter } = setup()
    broker.observe("s1", REQ)
    expect(
      await broker.respond({
        type: "permission.respond",
        sessionId: "s1",
        permissionId: "p1",
        response: "allow",
      }),
    ).toBe(true)
    expect(resolved(emitted)).toEqual([
      { type: "permission.resolved", permissionId: "p1", response: "allow", reason: "user" },
    ])
    expect(adapter.answers).toEqual([{ id: "p1", response: "allow" }])
    // The adapter's own echo of the resolution is swallowed (no duplicate).
    expect(
      broker.observe("s1", { type: "permission.resolved", permissionId: "p1", response: "allow" }),
    ).toBeNull()
    expect(broker.pendingCount()).toBe(0)
  })

  test("deny: resolved(deny) and no follow-up prompt", async () => {
    const { broker, emitted, adapter } = setup()
    broker.observe("s1", REQ)
    await broker.respond({
      type: "permission.respond",
      sessionId: "s1",
      permissionId: "p1",
      response: "deny",
    })
    expect(resolved(emitted)[0]).toMatchObject({ response: "deny", reason: "user" })
    broker.observe("s1", { type: "agent.completed" })
    await tick()
    expect(adapter.prompts).toEqual([])
  })

  test("feedback: deny + feedback, then routed into the next turn after the run ends", async () => {
    const { broker, emitted, adapter } = setup()
    broker.observe("s1", REQ)
    await broker.respond({
      type: "permission.respond",
      sessionId: "s1",
      permissionId: "p1",
      response: "deny",
      feedback: "list only open PRs",
    })
    expect(resolved(emitted)[0]).toMatchObject({
      response: "deny",
      feedback: "list only open PRs",
      reason: "user",
    })
    expect(adapter.answers[0]).toEqual({
      id: "p1",
      response: "deny",
      feedback: "list only open PRs",
    })
    // Not sent mid-run…
    await tick()
    expect(adapter.prompts).toEqual([])
    // …but as the next turn once the run ends.
    broker.observe("s1", { type: "agent.completed" })
    await tick()
    expect(adapter.prompts).toHaveLength(1)
    expect(adapter.prompts[0]?.sessionId).toBe("s1")
    expect(adapter.prompts[0]?.text).toContain("list only open PRs")
    // The summary in the prompt is the REDACTED action.
    expect(adapter.prompts[0]?.text).toBe(
      feedbackPrompt(`run \`GITHUB_TOKEN=${REDACTED} gh pr list\``, "list only open PRs"),
    )
  })

  test("feedback is keyed by session — another session's run end doesn't flush it", async () => {
    const { broker, adapter } = setup()
    broker.observe("s1", REQ)
    await broker.respond({
      type: "permission.respond",
      sessionId: "s1",
      permissionId: "p1",
      response: "deny",
      feedback: "x",
    })
    broker.observe("s2", { type: "agent.completed" })
    await tick()
    expect(adapter.prompts).toEqual([])
  })

  test("unknown, stale, duplicate, or other-session ids are rejected", async () => {
    const { broker, adapter } = setup()
    broker.observe("s1", REQ)
    const base = { type: "permission.respond" as const, response: "allow" as const }
    expect(await broker.respond({ ...base, sessionId: "s2", permissionId: "p1" })).toBe(false)
    expect(await broker.respond({ ...base, sessionId: "s1", permissionId: "nope" })).toBe(false)
    expect(await broker.respond({ ...base, sessionId: "s1", permissionId: "p1" })).toBe(true)
    expect(await broker.respond({ ...base, sessionId: "s1", permissionId: "p1" })).toBe(false)
    expect(adapter.answers).toHaveLength(1)
  })
})

describe("ApprovalBroker — redaction", () => {
  test("description, action, and legacy input are redacted before the wire", () => {
    const { broker } = setup()
    const out = broker.observe("s1", REQ)
    expect(out?.type).toBe("permission.requested")
    if (out?.type !== "permission.requested") return
    const wire = JSON.stringify(out)
    expect(wire).not.toContain("abc12345")
    expect(wire).not.toContain("zzz")
    expect(out.action).toEqual({ kind: "command", command: `GITHUB_TOKEN=${REDACTED} gh pr list` })
    expect(out.checkpoint).toBe("command")
    expect(typeof out.expiresAt).toBe("number")
  })

  test("file_edit diffs and plans are redacted, incl. host env literals", () => {
    const { broker } = setup()
    const out = broker.observe("s1", {
      type: "permission.requested",
      permissionId: "p2",
      description: "Edit .env",
      action: {
        kind: "file_edit",
        path: ".env",
        diff: "+STRIPE_SECRET=sk_live_1\n+X=host-secret-value\n",
      },
    })
    const plan = broker.observe("s1", {
      type: "permission.requested",
      permissionId: "p3",
      description: "Plan",
      action: { kind: "plan", steps: ["export AWS_SECRET_ACCESS_KEY=abc then deploy"] },
    })
    expect(JSON.stringify(out)).not.toContain("sk_live_1")
    expect(JSON.stringify(out)).not.toContain("host-secret-value")
    expect(JSON.stringify(plan)).not.toContain("=abc")
    broker.dispose()
  })
})

describe("ApprovalBroker — timeout and stop", () => {
  test("a pending approval auto-denies on timeout", async () => {
    const { broker, emitted, adapter } = setup({ kind: "local" }, 20)
    broker.observe("s1", REQ)
    await new Promise((r) => setTimeout(r, 60))
    expect(resolved(emitted)).toEqual([
      { type: "permission.resolved", permissionId: "p1", response: "deny", reason: "timeout" },
    ])
    expect(adapter.answers).toEqual([{ id: "p1", response: "deny" }])
    expect(broker.pendingCount()).toBe(0)
  })

  test("per-session timeoutMs from checkpoints overrides the default", () => {
    const { broker } = setup({ kind: "local" }, 60_000)
    broker.setCheckpoints("s1", { plan: false, fileWrite: false, command: true, timeoutMs: 15_000 })
    const before = Date.now()
    const out = broker.observe("s1", REQ)
    if (out?.type !== "permission.requested") throw new Error("expected request")
    expect(out.expiresAt ?? 0).toBeLessThanOrEqual(before + 15_000 + 50)
    broker.dispose()
  })

  test("session stop (abort) resolves pending as session_stopped and drops queued feedback", async () => {
    const { broker, emitted, adapter } = setup()
    broker.observe("s1", REQ)
    broker.observe("s1", { ...REQ, permissionId: "p9" } as AgentEvent)
    broker.clearSession("s1")
    expect(resolved(emitted).map((e) => e.type === "permission.resolved" && e.reason)).toEqual([
      "session_stopped",
      "session_stopped",
    ])
    expect(broker.pendingCount("s1")).toBe(0)
    broker.observe("s1", { type: "agent.completed" })
    await tick()
    expect(adapter.prompts).toEqual([])
  })

  test("run end with a still-pending approval settles it (never hangs)", () => {
    const { broker, emitted } = setup()
    broker.observe("s1", REQ)
    broker.observe("s1", { type: "agent.failed", error: "boom" })
    expect(resolved(emitted)[0]).toMatchObject({ reason: "session_stopped" })
    expect(broker.pendingCount()).toBe(0)
  })

  test("dispose clears every session's timers and pending approvals", async () => {
    const { broker, emitted } = setup({ kind: "local" }, 20)
    broker.observe("s1", REQ)
    broker.observe("s2", { ...REQ, permissionId: "p2" } as AgentEvent)
    broker.dispose()
    expect(broker.pendingCount()).toBe(0)
    const n = emitted.length
    await new Promise((r) => setTimeout(r, 50))
    expect(emitted.length).toBe(n) // no timer fired after dispose
  })
})

describe("ApprovalBroker — sender policy", () => {
  const respond = { type: "permission.respond" as const, sessionId: "s1", permissionId: "p1" }

  test("linked owner: the wrong user is rejected and the adapter is never called", async () => {
    const { broker, adapter, emitted } = setup({ kind: "owner", ownerUserId: "u1" })
    broker.observe("s1", REQ)
    expect(await broker.respond({ ...respond, response: "allow" }, "client:u2")).toBe(false)
    expect(adapter.answers).toEqual([])
    expect(resolved(emitted)).toEqual([])
    expect(broker.pendingCount("s1")).toBe(1)
    expect(await broker.respond({ ...respond, response: "allow" }, "client:u1")).toBe(true)
    broker.dispose()
  })

  test("linked owner: an unidentified (server-side key) sender is allowed", async () => {
    const { broker } = setup({ kind: "owner", ownerUserId: "u1" })
    broker.observe("s1", REQ)
    expect(await broker.respond({ ...respond, response: "deny" })).toBe(true)
  })

  test("closed policy rejects everyone; the approval then times out to deny", async () => {
    const policy = approvalPolicyFor({ transport: "ably", relayUrl: "", linkedUserId: undefined })
    const { broker, emitted } = setup(policy, 20)
    broker.observe("s1", REQ)
    expect(await broker.respond({ ...respond, response: "allow" }, "client:u1")).toBe(false)
    expect(await broker.respond({ ...respond, response: "allow" })).toBe(false)
    await new Promise((r) => setTimeout(r, 60))
    expect(resolved(emitted)[0]).toMatchObject({ response: "deny", reason: "timeout" })
  })

  test("checkpoints.set is gated by the same policy", () => {
    const { broker } = setup({ kind: "owner", ownerUserId: "u1" })
    const cfg = { plan: false, fileWrite: true, command: false }
    expect(broker.setCheckpoints("s1", cfg, "client:u2")).toBeNull()
    expect(broker.setCheckpoints("s1", cfg, "client:u1")).toMatchObject({
      type: "checkpoints.updated",
    })
  })

  test("approvalPolicyFor: linked Ably, unlinked Ably, loopback WS, remote WS", () => {
    expect(approvalPolicyFor({ transport: "ably", relayUrl: "", linkedUserId: "u1" })).toEqual({
      kind: "owner",
      ownerUserId: "u1",
    })
    expect(approvalPolicyFor({ transport: "ably", relayUrl: "" }).kind).toBe("closed")
    for (const url of ["ws://127.0.0.1:8787", "ws://localhost:8787", "ws://[::1]:8787"]) {
      expect(approvalPolicyFor({ transport: "ws", relayUrl: url }).kind).toBe("local")
    }
    for (const url of ["ws://192.168.1.5:8787", "wss://relay.example.com", "not a url"]) {
      expect(approvalPolicyFor({ transport: "ws", relayUrl: url }).kind).toBe("closed")
    }
  })

  test("authorizeApprover + isLoopbackUrl edge cases", () => {
    expect(authorizeApprover({ kind: "local" }, "anything").ok).toBe(true)
    expect(authorizeApprover({ kind: "owner", ownerUserId: "u1" }, "host:x").ok).toBe(false)
    expect(authorizeApprover({ kind: "owner", ownerUserId: "u1" }, "mcp:u1").ok).toBe(true)
    expect(authorizeApprover({ kind: "owner", ownerUserId: "u1" }, "mcp:u2").ok).toBe(false)
    expect(isLoopbackUrl("ws://127.evil.com")).toBe(false)
    expect(isLoopbackUrl("ws://127.0.0.2:1")).toBe(true)
  })
})
