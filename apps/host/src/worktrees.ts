import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, sep } from "node:path"
import { readGitDiff } from "@openremote/agent-adapters"
import type { ChangedFile, SessionWorktree } from "@openremote/protocol"
import type { HostStore, WorktreeRecord } from "./store.js"

/**
 * Per-session git worktrees (#138).
 *
 * A worktree session runs its agent in `<root>/<projectId>/<key>`, a `git
 * worktree` of the approved repo on its own new branch `roamux/s-<key>`, cut
 * from the main checkout's HEAD commit. That gives each session an isolated
 * working tree, branch and diff. The main checkout is never modified.
 *
 * SAFETY (CLAUDE.md §3):
 * - Every git call is argv-only `execFile`, with no shell. No client input reaches argv or a path: repo
 *   paths come from the host's approved-projects table, and keys/branches are
 *   generated here and re-checked against `BRANCH_RE`.
 * - Every worktree dir is asserted to live under `root`, which must sit
 *   outside every approved repo.
 * - Only `worktree add|remove|prune`, `branch -d` (the session's own branch on a
 *   failed create) and read-only queries run here. Never push, never `--force`,
 *   never stash/checkout in the main repo, and never touch any other branch.
 * - All mutating worktree ops are serialized per repo (git's index/ref locks).
 *
 * Teardown keeps the branch. A worktree with uncommitted changes is never
 * deleted: it is left on disk (state "kept") and the caller tells the user.
 */

const BRANCH_PREFIX = "roamux/s-"
const BRANCH_RE = /^roamux\/s-[0-9a-f]{8}$/
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/
const GIT_TIMEOUT_MS = 30_000

/** A refusal whose message is safe to show a client (no host paths). */
export class WorktreeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WorktreeError"
  }
}

export type WorktreeOutcome = {
  worktree: "removed" | "kept"
  branch: string
  uncommittedFiles: number
}

export type WorktreeDiff = { files: ChangedFile[]; branch: string; base: string }

type GitResult = { ok: boolean; stdout: string; stderr: string }

function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: stdout ?? "", stderr: stderr ?? "" }),
    )
  })
}

/** `child` is `parent` or somewhere below it. */
export function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

export class WorktreeManager {
  /** Realpath of the host-managed folder that holds every worktree. */
  readonly root: string
  private readonly log: (msg: string) => void
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly bySession = new Map<string, WorktreeRecord>()

  constructor(
    private readonly store: HostStore,
    opts: { root: string; log?: (msg: string) => void },
  ) {
    mkdirSync(opts.root, { recursive: true })
    this.root = realpathSync(opts.root)
    this.log = opts.log ?? (() => {})
  }

  /**
   * Whether sessions of the project at `path` can use a worktree: it is a git
   * repo with a commit, and its repo doesn't overlap the worktree root.
   */
  async supports(path: string): Promise<boolean> {
    if (!existsSync(path)) return false
    const top = await git(path, ["rev-parse", "--show-toplevel"])
    if (!top.ok || !this.outsideRoot(realpathOrSelf(top.stdout.trim()))) return false
    return (await git(path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).ok
  }

  /** Approved project paths that overlap the worktree root (for a startup warning). */
  overlapping(projectPaths: string[]): string[] {
    return projectPaths.filter((p) => !this.outsideRoot(realpathOrSelf(p)))
  }

  /**
   * Create a worktree + branch for a new session of the approved project at
   * `approvedPath`. Returns the record and the cwd the agent should run in
   * (the same subdir of the repo the project was approved at).
   */
  async create(
    projectId: string,
    approvedPath: string,
  ): Promise<{ record: WorktreeRecord; cwd: string }> {
    const approved = realpathOrSelf(approvedPath)
    const top = await git(approved, ["rev-parse", "--show-toplevel"])
    if (!top.ok) throw new WorktreeError("this project is not a git repository")
    const repoRoot = realpathOrSelf(top.stdout.trim())
    const rel = relative(repoRoot, approved)
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new WorktreeError("this project is not inside its git repository")
    }
    if (!this.outsideRoot(repoRoot)) {
      throw new WorktreeError("the host's worktree folder overlaps this project")
    }
    const segment = SAFE_SEGMENT.test(projectId) ? projectId : "project"

    const record = await this.withRepoLock(repoRoot, async () => {
      const head = await git(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
      if (!head.ok) throw new WorktreeError("this repository has no commits yet")
      const baseSha = head.stdout.trim()
      const sym = await git(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"])
      const baseName = sym.ok && sym.stdout.trim() ? sym.stdout.trim() : "HEAD"

      for (let attempt = 0; attempt < 5; attempt++) {
        const key = randomBytes(4).toString("hex")
        const branch = `${BRANCH_PREFIX}${key}`
        const dir = join(this.root, segment, key)
        if (!BRANCH_RE.test(branch) || existsSync(dir)) continue
        const taken = await git(repoRoot, [
          "show-ref",
          "--verify",
          "--quiet",
          `refs/heads/${branch}`,
        ])
        if (taken.ok) continue
        mkdirSync(join(this.root, segment), { recursive: true })
        const add = await git(repoRoot, ["worktree", "add", "-b", branch, dir, baseSha])
        if (!add.ok) {
          this.log(`worktree add failed in ${repoRoot}: ${add.stderr.trim()}`)
          throw new WorktreeError("git could not create a worktree for this project")
        }
        this.assertUnderRoot(dir)
        const rec: WorktreeRecord = {
          key,
          sessionId: null,
          projectId,
          repoRoot,
          dir,
          branch,
          baseSha,
          baseName,
          state: "active",
        }
        this.store.saveWorktree(rec)
        return rec
      }
      throw new WorktreeError("could not pick a unique branch name; try again")
    })
    return { record, cwd: rel ? join(record.dir, rel) : record.dir }
  }

  /** Attach a created worktree to the session the harness made for it. */
  bind(key: string, sessionId: string): void {
    const rec = this.store.listWorktrees().find((w) => w.key === key)
    if (!rec) return
    rec.sessionId = sessionId
    this.store.saveWorktree(rec)
    this.bySession.set(sessionId, rec)
  }

  /** Branch + base for the wire (no paths). */
  info(sessionId: string): SessionWorktree | undefined {
    const rec = this.bySession.get(sessionId)
    return rec ? { branch: rec.branch, base: baseLabel(rec) } : undefined
  }

  /** The approved project a worktree session belongs to. */
  projectOf(sessionId: string): string | undefined {
    return this.bySession.get(sessionId)?.projectId
  }

  /** The session's changes: its worktree (committed + not) vs the base commit. */
  diff(sessionId: string): WorktreeDiff | undefined {
    const rec = this.bySession.get(sessionId)
    if (!rec) return undefined
    return { files: readGitDiff(rec.dir, rec.baseSha), branch: rec.branch, base: baseLabel(rec) }
  }

  /**
   * Session ended: remove its worktree if clean (keeping the branch), or keep
   * it if it has uncommitted changes. `undefined` if the session had none.
   */
  async release(sessionId: string): Promise<WorktreeOutcome | undefined> {
    const rec = this.bySession.get(sessionId)
    if (!rec) return undefined
    this.bySession.delete(sessionId)
    return this.withRepoLock(rec.repoRoot, () => this.removeIfClean(rec))
  }

  /**
   * Undo a create whose harness never started: remove the (clean, fresh)
   * worktree and its branch, which has no commits of its own yet.
   */
  async discard(key: string): Promise<void> {
    const rec = this.store.listWorktrees().find((w) => w.key === key)
    if (!rec) return
    await this.withRepoLock(rec.repoRoot, async () => {
      const outcome = await this.removeIfClean(rec)
      if (outcome.worktree === "removed" && BRANCH_RE.test(rec.branch)) {
        // `-d` (not -D): git refuses if the branch somehow gained commits.
        await git(rec.repoRoot, ["branch", "-d", rec.branch])
      }
    })
  }

  /**
   * Host start: no session survives a restart, so every recorded worktree is
   * an orphan. Remove the clean ones (branches stay), keep dirty ones, and let
   * git forget worktrees whose folders were deleted by hand.
   */
  async pruneOnStart(): Promise<{ removed: number; kept: WorktreeOutcome[] }> {
    let removed = 0
    const kept: WorktreeOutcome[] = []
    const repos = new Set<string>()
    for (const rec of this.store.listWorktrees()) {
      repos.add(rec.repoRoot)
      const outcome = await this.withRepoLock(rec.repoRoot, () => this.removeIfClean(rec))
      if (outcome.worktree === "removed") removed++
      else kept.push(outcome)
    }
    for (const repo of repos) {
      if (existsSync(repo)) await this.withRepoLock(repo, () => git(repo, ["worktree", "prune"]))
    }
    return { removed, kept }
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /** Caller holds the repo lock. */
  private async removeIfClean(rec: WorktreeRecord): Promise<WorktreeOutcome> {
    const base = { branch: rec.branch }
    if (!existsSync(rec.dir)) {
      // Folder already gone: just drop git's admin entry and our row.
      if (existsSync(rec.repoRoot)) await git(rec.repoRoot, ["worktree", "prune"])
      this.store.deleteWorktree(rec.key)
      return { ...base, worktree: "removed", uncommittedFiles: 0 }
    }
    this.assertUnderRoot(rec.dir)
    const status = await git(rec.dir, ["status", "--porcelain", "--untracked-files=all"])
    const dirty = status.ok ? status.stdout.split("\n").filter(Boolean).length : -1
    if (dirty !== 0) {
      // Uncommitted work (or a status we couldn't read): never delete it.
      this.store.saveWorktree({ ...rec, state: "kept" })
      this.log(
        `kept worktree for ${rec.branch}: ${dirty < 0 ? "status unreadable" : `${dirty} uncommitted file(s)`}`,
      )
      return { ...base, worktree: "kept", uncommittedFiles: Math.max(dirty, 0) }
    }
    // No --force: git itself refuses if anything changed since our check.
    const rm = await git(rec.repoRoot, ["worktree", "remove", rec.dir])
    if (!rm.ok) {
      this.store.saveWorktree({ ...rec, state: "kept" })
      this.log(`kept worktree for ${rec.branch}: git refused removal (${rm.stderr.trim()})`)
      return { ...base, worktree: "kept", uncommittedFiles: 0 }
    }
    this.store.deleteWorktree(rec.key)
    return { ...base, worktree: "removed", uncommittedFiles: 0 }
  }

  /** Worktrees must never land inside a user's working tree (or vice versa). */
  private outsideRoot(repoPath: string): boolean {
    return !isInside(this.root, repoPath) && !isInside(repoPath, this.root)
  }

  private assertUnderRoot(dir: string): void {
    const real = realpathOrSelf(dir)
    if (!real.startsWith(this.root + sep)) {
      throw new Error(`refusing to operate on ${real}: outside the worktree root`)
    }
  }

  /** Run `fn` after every earlier op on this repo has settled. */
  private withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(repoRoot) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.catch(() => {})
    this.locks.set(repoRoot, tail)
    void tail.then(() => {
      if (this.locks.get(repoRoot) === tail) this.locks.delete(repoRoot)
    })
    return next
  }
}

function baseLabel(rec: WorktreeRecord): string {
  return `${rec.baseName}@${rec.baseSha.slice(0, 7)}`
}
