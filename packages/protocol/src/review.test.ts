import { describe, expect, test } from "bun:test"
import { z } from "zod"
import {
  AgentEventSchema,
  ChangedFileSchema,
  CommentAnchorSchema,
  MAX_REVIEW_CHARS,
  MAX_REVIEW_COMMENTS,
  RemoteCommandSchema,
  findPatchLine,
  parsePatchLines,
} from "./index.js"

const anchor = {
  kind: "diff_line" as const,
  path: "src/auth.ts",
  line: 3,
  side: "new" as const,
  revision: "abc123def4567890",
  base: "main@1a2b3c4",
}

const review = (over: Record<string, unknown> = {}) => ({
  type: "review.submit",
  sessionId: "s",
  viewerId: "tab_1",
  verdict: "request_changes",
  permissionId: "perm_1",
  comments: [{ anchor, text: "keep returning false here" }],
  ...over,
})

/**
 * Frozen pre-#143 views (what a #141-era peer parses). New shapes must be
 * dropped WHOLE by them, and existing frames must keep parsing.
 */
const V1Anchor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("session") }),
  z.object({ kind: z.literal("plan_step"), permissionId: z.string(), stepIndex: z.number() }),
])
const V1Comment = z.object({ id: z.string(), text: z.string(), anchor: V1Anchor })
const V1Event = z.discriminatedUnion("type", [
  z.object({ type: z.literal("comment.added"), comment: V1Comment }),
  z.object({ type: z.literal("comments.snapshot"), comments: z.array(V1Comment) }),
  z.object({ type: z.literal("agent.completed") }),
])
const V1Command = z.discriminatedUnion("type", [
  z.object({ type: z.literal("comment.post"), sessionId: z.string(), anchor: V1Anchor.optional() }),
  z.object({
    type: z.literal("permission.respond"),
    sessionId: z.string(),
    permissionId: z.string(),
    response: z.enum(["allow", "deny"]),
  }),
])
const V1File = z.object({ path: z.string(), patch: z.string() })

describe("diff-line anchors (#143)", () => {
  test("round-trip through a comment.post", () => {
    const cmd = {
      type: "comment.post",
      sessionId: "s",
      viewerId: "tab_1",
      text: "why?",
      anchor,
    }
    const parsed = RemoteCommandSchema.parse(JSON.parse(JSON.stringify(cmd)))
    expect(parsed.type === "comment.post" && parsed.anchor).toEqual(anchor)
  })

  test("paths must be repo-relative", () => {
    for (const path of [
      "/etc/passwd",
      "\\\\host\\share",
      "C:/Users/x",
      "../outside",
      "a/../../b",
    ]) {
      expect(CommentAnchorSchema.safeParse({ ...anchor, path }).success).toBe(false)
    }
    expect(CommentAnchorSchema.safeParse({ ...anchor, path: "a/b..c/d.ts" }).success).toBe(true)
  })

  test("line, side and revision are required and bounded", () => {
    expect(CommentAnchorSchema.safeParse({ ...anchor, line: 0 }).success).toBe(false)
    expect(CommentAnchorSchema.safeParse({ ...anchor, side: "both" }).success).toBe(false)
    const { revision: _r, ...noRev } = anchor
    expect(CommentAnchorSchema.safeParse(noRev).success).toBe(false)
  })

  test("ChangedFile.revision is optional and stripped by older peers", () => {
    const file = { path: "a", status: "modified", patch: "", additions: 0, deletions: 0 }
    expect(ChangedFileSchema.parse(file).revision).toBeUndefined()
    expect(ChangedFileSchema.parse({ ...file, revision: "r1" }).revision).toBe("r1")
    expect(V1File.parse({ ...file, revision: "r1" })).toEqual({ path: "a", patch: "" })
  })
})

describe("review.submit (#143)", () => {
  test("a full review parses, comments default to []", () => {
    expect(RemoteCommandSchema.safeParse(review()).success).toBe(true)
    const p = RemoteCommandSchema.parse(review({ verdict: "approve", comments: undefined }))
    expect(p.type === "review.submit" && p.comments).toEqual([])
  })

  test("approve/deny need a permissionId; request_changes may stand alone", () => {
    expect(
      RemoteCommandSchema.safeParse(review({ verdict: "approve", permissionId: undefined }))
        .success,
    ).toBe(false)
    expect(
      RemoteCommandSchema.safeParse(review({ verdict: "deny", permissionId: undefined })).success,
    ).toBe(false)
    expect(RemoteCommandSchema.safeParse(review({ permissionId: undefined })).success).toBe(true)
  })

  test("request_changes needs a comment or a summary", () => {
    expect(RemoteCommandSchema.safeParse(review({ comments: [] })).success).toBe(false)
    expect(
      RemoteCommandSchema.safeParse(review({ comments: [], summary: "redo it" })).success,
    ).toBe(true)
  })

  test("caps: comment count and total characters", () => {
    const one = { anchor: { kind: "session" }, text: "x" }
    const many = Array.from({ length: MAX_REVIEW_COMMENTS + 1 }, () => one)
    expect(RemoteCommandSchema.safeParse(review({ comments: many })).success).toBe(false)
    const long = { anchor: { kind: "session" }, text: "y".repeat(2_000) }
    const tooMuch = Array.from({ length: Math.ceil(MAX_REVIEW_CHARS / 2_000) + 1 }, () => long)
    expect(RemoteCommandSchema.safeParse(review({ comments: tooMuch })).success).toBe(false)
  })

  test("review.submitted event parses", () => {
    const ev = {
      type: "review.submitted",
      reviewId: "r_1",
      verdict: "request_changes",
      permissionId: "perm_1",
      author: { userId: "u1", label: "dev" },
      commentIds: ["c_1"],
    }
    expect(AgentEventSchema.safeParse(ev).success).toBe(true)
  })
})

describe("old peers (#143 is additive within v1)", () => {
  const diffComment = { id: "c_2", text: "t", anchor }
  const sessionComment = { id: "c_1", text: "t", anchor: { kind: "session" } }

  test("an older host drops review.submit and diff-line comment.post whole", () => {
    expect(V1Command.safeParse(review()).success).toBe(false)
    expect(V1Command.safeParse({ type: "comment.post", sessionId: "s", anchor }).success).toBe(
      false,
    )
    // …while existing commands still parse.
    expect(
      V1Command.safeParse({
        type: "permission.respond",
        sessionId: "s",
        permissionId: "p",
        response: "deny",
      }).success,
    ).toBe(true)
  })

  test("an older client keeps its legacy snapshot and drops only the appended one", () => {
    const legacy = { type: "comments.snapshot", comments: [sessionComment] }
    const appended = { type: "comments.snapshot", comments: [diffComment], append: true }
    expect(V1Event.safeParse(legacy).success).toBe(true)
    expect(V1Event.safeParse(appended).success).toBe(false)
    expect(V1Event.safeParse({ type: "review.submitted", reviewId: "r" }).success).toBe(false)
    // New clients accept the appended snapshot (full comment shape).
    const full = {
      ...diffComment,
      author: { userId: "u1", label: "dev" },
      toAgent: true,
      delivery: "queued",
      createdAt: 1,
    }
    const parsed = AgentEventSchema.parse({ ...appended, comments: [full] })
    expect(parsed.type === "comments.snapshot" && parsed.append).toBe(true)
  })
})

describe("parsePatchLines", () => {
  const patch = [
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

  test("numbers old and new sides from the hunk header", () => {
    const lines = parsePatchLines(patch)
    expect(lines.map((l) => l.kind)).toEqual([
      "meta",
      "meta",
      "hunk",
      "ctx",
      "del",
      "add",
      "add",
      "ctx",
    ])
    expect(lines[3]).toMatchObject({ oldNo: 1, newNo: 1 })
    expect(lines[4]).toMatchObject({ oldNo: 2, text: "-  return false" })
    expect(lines[6]).toMatchObject({ newNo: 3, text: "+  return true" })
    expect(lines[7]).toMatchObject({ oldNo: 3, newNo: 4 })
  })

  test("findPatchLine resolves a (side, line) anchor", () => {
    const lines = parsePatchLines(patch)
    expect(lines[findPatchLine(lines, "new", 3)]?.text).toBe("+  return true")
    expect(lines[findPatchLine(lines, "old", 2)]?.text).toBe("-  return false")
    expect(findPatchLine(lines, "new", 99)).toBe(-1)
  })
})
