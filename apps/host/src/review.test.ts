import { afterEach, describe, expect, test } from "bun:test"
import { MockAgentAdapter } from "@openremote/agent-adapters"
import type { AgentEvent, ChangedFile, DiffLineAnchor, RemoteCommand } from "@openremote/protocol"
import { ApprovalBroker, type ApprovalPolicy } from "./approval-broker.js"
import { CollabHub } from "./collab-hub.js"
import { handleCommand } from "./command-handler.js"
import { HostSessionManager, SessionRejection } from "./host-session-manager.js"
import { createRedactor } from "./redact.js"
import {
  DEFAULT_CHANGES_FEEDBACK,
  ReviewCoordinator,
  diffLineContext,
  fileRevision,
} from "./review.js"
import { HostStore } from "./store.js"

/** Records prompts and permission answers without running the mock's script. */
class SpyAdapter extends MockAgentAdapter {
  readonly answers: Array<{ permissionId: string; response: string; feedback?: string }> = []
  override async sendPrompt(sessionId: string, text: string): Promise<void> {
    this.prompts.push({ sessionId, text })
  }
  override async respondToPermission(
    _sessionId: string,
    permissionId: string,
    response: "allow" | "deny",
    feedback?: string,
  ): Promise<void> {
    this.answers.push({ permissionId, response, ...(feedback ? { feedback } : {}) })
  }
}

const PATCH = [
  "--- a/src/auth.ts",
  "+++ b/src/auth.ts",
  "@@ -1,3 +1,4 @@",
  " export function auth() {",
  "-  return false",
  "+  // TODO: real check",
  "+  return true",
  " }",
  "",
].join("\n")
const FILE: ChangedFile = {
  path: "src/auth.ts",
  status: "modified",
  patch: PATCH,
  additions: 2,
  deletions: 1,
}
const ME = "client:u1"
const tick = () => new Promise((r) => setTimeout(r, 5))

const hubs: CollabHub[] = []
afterEach(() => {
  for (const h of hubs.splice(0)) h.dispose()
})

function setup(opts: { policy?: ApprovalPolicy; runOpen?: boolean } = {}) {
  const policy = opts.policy ?? { kind: "owner", ownerUserId: "u1" }
  const adapter = new SpyAdapter({ seedSession: false, stepMs: 1 })
  const emitted: AgentEvent[] = []
  const open = new Set<string>(opts.runOpen ? ["s1"] : [])
  const redactor = createRedactor(["host-secret-value"])
  // The hub needs the coordinator and vice versa: break the cycle with a ref.
  const ref: { review?: ReviewCoordinator } = {}
  const hub = new CollabHub({
    policy,
    redactor,
    emit: (_sid, event) => emitted.push(event),
    isRunOpen: (sid) => open.has(sid),
    sendPrompt: (sid, text) => adapter.sendPrompt(sid, text),
    anchorContext: (sid, anchor) => ref.review?.contextFor(sid, anchor) ?? { stale: true },
  })
  hubs.push(hub)
  const broker = new ApprovalBroker({
    resolveAdapter: () => adapter,
    emit: (_sid, event) => emitted.push(event),
    policy,
    redactor,
    followUp: (sid) => hub.takeFollowUp(sid),
  })
  const review = new ReviewCoordinator({ collab: hub, approvals: broker, redactor })
  ref.review = review
  const [served] = review.rememberDiff("s1", [FILE])
  const anchor: DiffLineAnchor = {
    kind: "diff_line",
    path: "src/auth.ts",
    line: 3,
    side: "new",
    revision: served?.revision ?? "",
    base: "main@1a2b3c4",
  }
  return { hub, broker, review, adapter, emitted, open, anchor }
}

type Submit = Extract<RemoteCommand, { type: "review.submit" }>
const submit = (over: Partial<Submit> = {}): Submit => ({
  type: "review.submit",
  sessionId: "s1",
  viewerId: "tab_1",
  verdict: "request_changes",
  comments: [],
  ...over,
})

const planRequest = {
  type: "permission.requested" as const,
  permissionId: "p1",
  description: "Approve plan before execution",
  action: { kind: "plan" as const, steps: ["Read README.md", "Edit src/auth.ts"] },
  checkpoint: "plan" as const,
}

describe("diff-line anchors: staleness", () => {
  const redact = (s: string) => s

  test("a fresh anchor quotes the commented line with context", () => {
    const anchor = { ...setup().anchor }
    const ctx = diffLineContext([{ ...FILE, revision: fileRevision(FILE) }], anchor, redact)
    expect(ctx.stale).toBe(false)
    expect(ctx.excerpt).toContain("→ +  return true")
    expect(ctx.excerpt).toContain("  -  return false")
  })

  test("a changed diff, a vanished file or a missing line marks it stale", () => {
    const { anchor } = setup()
    const changed = { ...FILE, patch: PATCH.replace("true", "auth.ok()") }
    expect(
      diffLineContext([{ ...changed, revision: fileRevision(changed) }], anchor, redact).stale,
    ).toBe(true)
    expect(diffLineContext([], anchor, redact).stale).toBe(true)
    expect(diffLineContext(undefined, anchor, redact).stale).toBe(true)
    const fresh = [{ ...FILE, revision: fileRevision(FILE) }]
    expect(diffLineContext(fresh, { ...anchor, line: 99 }, redact).stale).toBe(true)
  })

  test("the excerpt is redacted", () => {
    const secret = { ...FILE, patch: PATCH.replace("return true", "return 'host-secret-value'") }
    const r = createRedactor(["host-secret-value"]).text
    const ctx = diffLineContext(
      [{ ...secret, revision: fileRevision(secret) }],
      { ...setup().anchor, revision: fileRevision(secret) },
      r,
    )
    expect(ctx.excerpt).not.toContain("host-secret-value")
  })
})

describe("review.submit", () => {
  test("inline comments reach the agent's next turn with file:line context", async () => {
    const { review, adapter, anchor } = setup()
    await review.submit(
      submit({ comments: [{ anchor, text: "keep this false until the real check lands" }] }),
      ME,
      "m1",
    )
    await tick()
    expect(adapter.prompts.length).toBe(1)
    const text = adapter.prompts[0]?.text ?? ""
    expect(text).toContain("on src/auth.ts:3 (new side, diff vs main@1a2b3c4)")
    expect(text).toContain("> → +  return true")
    expect(text).toContain("keep this false until the real check lands")
  })

  test("a stale anchor is flagged to the agent instead of quoting a moved line", async () => {
    const { review, adapter, anchor } = setup()
    await review.submit(
      submit({ comments: [{ anchor: { ...anchor, revision: "old" }, text: "hm" }] }),
      ME,
      "m1",
    )
    await tick()
    expect(adapter.prompts[0]?.text).toContain("[stale: the diff changed since this comment")
    expect(adapter.prompts[0]?.text).not.toContain("return true")
  })

  test("request changes = deny + feedback + comments, as ONE follow-up turn", async () => {
    const { review, broker, adapter, emitted, anchor, open } = setup({ runOpen: true })
    broker.observe("s1", planRequest)
    await review.submit(
      submit({
        permissionId: "p1",
        comments: [
          { anchor, text: "don't flip this to true" },
          {
            anchor: { kind: "plan_step", permissionId: "p1", stepIndex: 1 },
            text: "add a test first",
          },
        ],
      }),
      ME,
      "m1",
    )
    // One step: the approval is denied with the default feedback right away.
    expect(adapter.answers).toEqual([
      { permissionId: "p1", response: "deny", feedback: DEFAULT_CHANGES_FEEDBACK },
    ])
    expect(broker.isPending("s1", "p1")).toBe(false)
    expect(adapter.prompts).toEqual([])
    // The run ends → exactly one turn with feedback + both comments.
    open.delete("s1")
    broker.observe("s1", { type: "agent.completed" })
    await tick()
    expect(adapter.prompts.length).toBe(1)
    const text = adapter.prompts[0]?.text ?? ""
    expect(text).toContain("declined your request to the proposed plan")
    expect(text).toContain("on src/auth.ts:3")
    expect(text).toContain("on step 2 of the proposed plan")
    const submitted = emitted.find((e) => e.type === "review.submitted")
    expect(submitted).toMatchObject({
      verdict: "request_changes",
      permissionId: "p1",
      reviewId: "r_m1",
    })
    expect(submitted?.type === "review.submitted" && submitted.commentIds).toEqual([
      "c_m1_0",
      "c_m1_1",
    ])
  })

  test("a summary becomes the feedback text", async () => {
    const { review, broker, adapter } = setup({ runOpen: true })
    broker.observe("s1", planRequest)
    await review.submit(submit({ permissionId: "p1", summary: "smaller steps please" }), ME, "m1")
    expect(adapter.answers[0]?.feedback).toBe("smaller steps please")
  })

  test("approve from the review view allows the pending action", async () => {
    const { review, broker, adapter, emitted } = setup({ runOpen: true })
    broker.observe("s1", planRequest)
    await review.submit(submit({ verdict: "approve", permissionId: "p1" }), ME, "m1")
    expect(adapter.answers).toEqual([{ permissionId: "p1", response: "allow" }])
    expect(emitted.some((e) => e.type === "permission.resolved" && e.response === "allow")).toBe(
      true,
    )
  })

  test("the wrong user is rejected: no comments, approval still pending, no events", async () => {
    const { review, broker, adapter, emitted, anchor } = setup({ runOpen: true })
    broker.observe("s1", planRequest)
    const before = emitted.length
    const out = await review.submit(
      submit({ permissionId: "p1", comments: [{ anchor, text: "x" }] }),
      "client:u2",
      "m1",
    )
    expect(out).toEqual([])
    expect(emitted.length).toBe(before)
    expect(adapter.answers).toEqual([])
    expect(broker.isPending("s1", "p1")).toBe(true)
  })

  test("a review for an approval that's no longer pending is refused whole", async () => {
    const { review, adapter, emitted, anchor } = setup()
    await expect(
      review.submit(submit({ permissionId: "gone", comments: [{ anchor, text: "x" }] }), ME, "m1"),
    ).rejects.toBeInstanceOf(SessionRejection)
    expect(emitted.filter((e) => e.type === "comment.added")).toEqual([])
    expect(adapter.prompts).toEqual([])
  })

  test("a review that doesn't fit the agent queue is refused whole", async () => {
    const { hub, review, emitted } = setup({ runOpen: true })
    const fill = Array.from({ length: 15 }, () => ({
      anchor: { kind: "session" as const },
      text: "q",
    }))
    await review.submit(submit({ comments: fill }), ME, "m1")
    const added = emitted.filter((e) => e.type === "comment.added").length
    await expect(review.submit(submit({ comments: fill }), ME, "m2")).rejects.toBeInstanceOf(
      SessionRejection,
    )
    expect(emitted.filter((e) => e.type === "comment.added").length).toBe(added)
    expect(hub.takeFollowUp("s1")).toContain("teammate comment")
  })

  test("without an approval, an idle session gets the review as exactly one prompt", async () => {
    const { review, adapter, anchor } = setup()
    await review.submit(
      submit({
        summary: "two things",
        comments: [
          { anchor, text: "a" },
          { anchor, text: "b" },
        ],
      }),
      ME,
      "m1",
    )
    await tick()
    expect(adapter.prompts.length).toBe(1)
    expect(adapter.prompts[0]?.text).toContain("two things")
  })

  test("diff-line comments replay in an appended snapshot (old clients keep the rest)", async () => {
    const { hub, review, anchor } = setup({ runOpen: true })
    hub.handle(
      { type: "comment.post", sessionId: "s1", viewerId: "tab_1", text: "general", toAgent: false },
      ME,
    )
    await review.submit(submit({ comments: [{ anchor, text: "inline" }] }), ME, "m1")
    const [first, second] = hub.handle({ type: "comments.list", sessionId: "s1" }, ME)
    expect(first?.type === "comments.snapshot" && first.comments.map((c) => c.text)).toEqual([
      "general",
    ])
    expect(second?.type === "comments.snapshot" && second.append).toBe(true)
    expect(second?.type === "comments.snapshot" && second.comments.map((c) => c.text)).toEqual([
      "inline",
    ])
  })
})

describe("command handler (#143)", () => {
  async function host(withReview: boolean) {
    const store = new HostStore(":memory:")
    const manager = new HostSessionManager(store)
    const adapter = new SpyAdapter({ seedSession: false, stepMs: 1 })
    adapter.seedDiff([FILE])
    manager.register(adapter)
    store.approveProject({ id: "proj_demo", label: "demo", absPath: "/tmp/demo" })
    const session = await manager.createSession({ projectId: "proj_demo", harnessType: "mock" })
    const { review } = setup()
    return { manager, session, ctx: withReview ? { review, commandId: "m1", senderId: ME } : {} }
  }

  test("diff.request stamps revisions only on a review-capable host", async () => {
    for (const withReview of [true, false]) {
      const { manager, session, ctx } = await host(withReview)
      const [reply] = await handleCommand(
        manager,
        { type: "diff.request", sessionId: session.id },
        ctx,
      )
      const ev = reply?.kind === "event" ? reply.event : undefined
      const rev = ev?.type === "diff.snapshot" ? ev.files[0]?.revision : undefined
      expect(rev).toBe(withReview ? fileRevision(FILE) : undefined)
    }
  })

  test("an older host (no review coordinator) ignores review.submit", async () => {
    const { manager, session, ctx } = await host(false)
    const out = await handleCommand(
      manager,
      { ...submit(), sessionId: session.id, summary: "x" },
      ctx,
    )
    expect(out).toEqual([])
  })
})
