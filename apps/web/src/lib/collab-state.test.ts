import { describe, expect, test } from "bun:test"
import type { AgentEvent, SessionComment } from "@openremote/protocol"
import { EMPTY_COLLAB, applyCollabEvent, isCollabEvent } from "./collab-state"

const comment = (id: string, delivery: SessionComment["delivery"] = "queued"): SessionComment => ({
  id,
  author: { userId: "u1", label: "dev · Mac" },
  text: `text ${id}`,
  anchor: { kind: "session" },
  toAgent: delivery !== "none",
  delivery,
  createdAt: 1,
})

const notMine = () => false

describe("collab client state (#141)", () => {
  test("only collab events are routed here", () => {
    expect(isCollabEvent({ type: "comment.added", comment: comment("a") })).toBe(true)
    expect(isCollabEvent({ type: "agent.completed" })).toBe(false)
  })

  test("comments append in order, dedupe by id, and flip to sent on delivery", () => {
    let s = EMPTY_COLLAB
    s = applyCollabEvent(s, "s1", { type: "comment.added", comment: comment("a") }, notMine, 1)
    s = applyCollabEvent(s, "s1", { type: "comment.added", comment: comment("b") }, notMine, 2)
    s = applyCollabEvent(s, "s1", { type: "comment.added", comment: comment("a") }, notMine, 3)
    expect(s.comments.s1?.map((c) => c.id)).toEqual(["a", "b"])
    s = applyCollabEvent(s, "s1", { type: "comment.delivered", commentIds: ["b"] }, notMine, 4)
    expect(s.comments.s1?.map((c) => c.delivery)).toEqual(["queued", "sent"])
    expect(s.collabSupported.s1).toBe(true)
    expect(s.comments.s2).toBeUndefined()
  })

  test("a snapshot replaces history; presence replaces members", () => {
    let s = applyCollabEvent(
      EMPTY_COLLAB,
      "s1",
      { type: "comment.added", comment: comment("old") },
      notMine,
      1,
    )
    s = applyCollabEvent(
      s,
      "s1",
      { type: "comments.snapshot", comments: [comment("x"), comment("y")] },
      notMine,
      2,
    )
    expect(s.comments.s1?.map((c) => c.id)).toEqual(["x", "y"])
    const members = [
      { viewerId: "t1", userId: "u1", label: "a", state: "viewing" as const, since: 1 },
    ]
    s = applyCollabEvent(s, "s1", { type: "presence.snapshot", members }, notMine, 3)
    expect(s.presence.s1).toEqual(members)
    s = applyCollabEvent(s, "s1", { type: "presence.snapshot", members: [] }, notMine, 4)
    expect(s.presence.s1).toEqual([])
  })

  test("our own prompt echo is skipped; another device's is shown once", () => {
    const echo = (commandId: string): AgentEvent => ({
      type: "prompt.echo",
      commandId,
      author: { userId: "u1", label: "dev · phone" },
      text: "add tests",
    })
    const mine = (id: string) => id === "m-mine"
    let s = applyCollabEvent(EMPTY_COLLAB, "s1", echo("m-mine"), mine, 1)
    expect(s.teammatePrompts.s1).toBeUndefined()
    s = applyCollabEvent(s, "s1", echo("m-other"), mine, 2)
    s = applyCollabEvent(s, "s1", echo("m-other"), mine, 3)
    expect(s.teammatePrompts.s1?.map((p) => [p.commandId, p.at])).toEqual([["m-other", 2]])
  })
})

describe("review state (#143)", () => {
  const inline = (id: string, createdAt: number): SessionComment => ({
    ...comment(id),
    anchor: { kind: "diff_line", path: "src/auth.ts", line: 3, side: "new", revision: "r1" },
    createdAt,
  })

  test("an appended snapshot merges diff-line comments in order, without duplicates", () => {
    let s = applyCollabEvent(
      EMPTY_COLLAB,
      "s1",
      {
        type: "comments.snapshot",
        comments: [
          { ...comment("a"), createdAt: 1 },
          { ...comment("c"), createdAt: 3 },
        ],
      },
      notMine,
      1,
    )
    s = applyCollabEvent(
      s,
      "s1",
      { type: "comments.snapshot", comments: [inline("b", 2), inline("b", 2)], append: true },
      notMine,
      2,
    )
    expect(s.comments.s1?.map((c) => c.id)).toEqual(["a", "b", "c"])
    // A plain snapshot still replaces.
    s = applyCollabEvent(s, "s1", { type: "comments.snapshot", comments: [] }, notMine, 3)
    expect(s.comments.s1).toEqual([])
  })

  test("review.submitted is recorded once per review", () => {
    const ev: AgentEvent = {
      type: "review.submitted",
      reviewId: "r_1",
      verdict: "request_changes",
      permissionId: "p1",
      author: { userId: "u1", label: "dev" },
      commentIds: ["c_1_0"],
    }
    expect(isCollabEvent(ev)).toBe(true)
    let s = applyCollabEvent(EMPTY_COLLAB, "s1", ev, notMine, 5)
    s = applyCollabEvent(s, "s1", ev, notMine, 6)
    expect(s.reviews.s1).toEqual([
      {
        reviewId: "r_1",
        verdict: "request_changes",
        permissionId: "p1",
        author: { userId: "u1", label: "dev" },
        commentIds: ["c_1_0"],
        at: 5,
      },
    ])
  })
})
