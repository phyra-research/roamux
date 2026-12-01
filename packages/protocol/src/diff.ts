import { z } from "zod"

/**
 * A normalized view of the files an agent changed in a session. Runtime-agnostic:
 * every harness maps its native diff/VCS output down to this shape inside its
 * adapter, so no OpenCode (or other runtime) type ever reaches the wire.
 */

export const ChangedFileSchema = z.object({
  /** Repo-relative path. */
  path: z.string(),
  status: z.enum(["added", "modified", "deleted"]),
  /** Unified-diff text for this file (git-style `--- / +++ / @@` hunks). */
  patch: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /**
   * #143: host-stamped content hash of this file's diff. Review comments
   * anchor to it, so a changed diff makes their anchors detectably stale.
   * Optional: older hosts don't send it, older clients strip it.
   */
  revision: z.string().max(64).optional(),
})
export type ChangedFile = z.infer<typeof ChangedFileSchema>

export const DiffSnapshotSchema = z.object({
  files: z.array(ChangedFileSchema),
})
export type DiffSnapshot = z.infer<typeof DiffSnapshotSchema>

/** One rendered line of a unified diff, with its old/new line numbers. */
export type PatchLine = {
  kind: "hunk" | "add" | "del" | "ctx" | "meta"
  /** Line number on the old (base) side — set for `del` and `ctx`. */
  oldNo?: number
  /** Line number on the new side — set for `add` and `ctx`. */
  newNo?: number
  /** The line as it appears in the patch, prefix included. */
  text: string
}

/**
 * Split a unified-diff patch into lines numbered from its `@@` headers. Pure
 * and browser-safe: the web UI uses it to number lines for inline comments,
 * and the host uses it to quote the commented line back to the agent.
 */
export function parsePatchLines(patch: string): PatchLine[] {
  const out: PatchLine[] = []
  let oldNo = 0
  let newNo = 0
  let inHunk = false
  const lines = patch.split("\n")
  if (lines.at(-1) === "") lines.pop()
  for (const text of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
    if (hunk) {
      oldNo = Number(hunk[1])
      newNo = Number(hunk[2])
      inHunk = true
      out.push({ kind: "hunk", text })
    } else if (!inHunk || text.startsWith("\\")) {
      out.push({ kind: "meta", text })
    } else if (text.startsWith("+")) {
      out.push({ kind: "add", newNo: newNo++, text })
    } else if (text.startsWith("-")) {
      out.push({ kind: "del", oldNo: oldNo++, text })
    } else {
      out.push({ kind: "ctx", oldNo: oldNo++, newNo: newNo++, text })
    }
  }
  return out
}

/** Index of the patch line a (side, line) anchor points at, or -1. */
export function findPatchLine(lines: PatchLine[], side: "old" | "new", line: number): number {
  return lines.findIndex((l) => (side === "old" ? l.oldNo : l.newNo) === line)
}
