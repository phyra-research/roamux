import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MockAgentAdapter } from "@openremote/agent-adapters"
import type { AgentSession } from "@openremote/protocol"
import { handleCommand } from "./command-handler.js"
import { HostSessionManager, type SessionEnded, SessionRejection } from "./host-session-manager.js"
import { sessionClosedMessage } from "./relay-connection.js"
import { HostStore } from "./store.js"
import { WorktreeManager } from "./worktrees.js"

// Real git, temp repos, mock agent only — no model, no network.

const tmpDirs: string[] = []
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tmpDirs.push(d)
  return d
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
}

/** A repo on `main` with one commit containing README.md. */
function makeRepo(name = "repo"): string {
  const dir = join(tmp(`rmx-${name}-`), name)
  mkdirSync(dir)
  git(dir, "init", "-q", "-b", "main")
  writeFileSync(join(dir, "README.md"), "hello\n")
  git(dir, "add", "README.md")
  git(dir, "commit", "-q", "-m", "init")
  return dir
}

const branches = (repo: string) =>
  git(repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean)

type Ctx = {
  store: HostStore
  worktrees: WorktreeManager
  manager: HostSessionManager
  ended: SessionEnded[]
  root: string
}

function setup(projects: Record<string, string>, maxSessions?: number): Ctx {
  const store = new HostStore(":memory:")
  for (const [id, absPath] of Object.entries(projects)) {
    store.approveProject({ id, label: id, absPath })
  }
  const root = join(tmp("rmx-wt-"), "worktrees")
  const worktrees = new WorktreeManager(store, { root })
  const manager = new HostSessionManager(store, { worktrees, maxSessions })
  manager.register(new MockAgentAdapter({ seedSession: false, stepMs: 1 }))
  const ended: SessionEnded[] = []
  manager.onSessionEnded((e) => ended.push(e))
  return { store, worktrees, manager, ended, root: worktrees.root }
}

const createWt = (c: Ctx, projectId: string): Promise<AgentSession> =>
  c.manager.createSession({ projectId, harnessType: "mock", worktree: true })

/** The worktree folder a session runs in (host-side only — test helper). */
function dirOf(c: Ctx, sessionId: string): string {
  const rec = c.store.listWorktrees().find((w) => w.sessionId === sessionId)
  if (!rec) throw new Error(`no worktree for ${sessionId}`)
  return rec.dir
}

describe("per-session worktrees (#138)", () => {
  test("two sessions on one repo get separate worktrees, branches and diffs", async () => {
    const repo = makeRepo()
    const c = setup({ p: repo })
    const a = await createWt(c, "p")
    const b = await createWt(c, "p")

    expect(a.worktree?.branch).toMatch(/^roamux\/s-[0-9a-f]{8}$/)
    expect(b.worktree?.branch).toMatch(/^roamux\/s-[0-9a-f]{8}$/)
    expect(a.worktree?.branch).not.toBe(b.worktree?.branch)
    expect(a.worktree?.base).toMatch(/^main@[0-9a-f]{7}$/)
    expect(a.title).toBe("p") // the project label, not the worktree folder name
    // No absolute host path on the wire.
    expect(a.projectPath).toBeUndefined()
    expect(JSON.stringify(await c.manager.listSessions())).not.toContain(c.root)

    const dirA = dirOf(c, a.id)
    const dirB = dirOf(c, b.id)
    expect(dirA).not.toBe(dirB)
    expect(dirA.startsWith(`${c.root}/`)).toBe(true)

    writeFileSync(join(dirA, "a.txt"), "from a\n")
    writeFileSync(join(dirB, "README.md"), "changed by b\n")
    git(dirB, "commit", "-qam", "b commits") // committed work on the branch still shows

    const diffA = await handleCommand(c.manager, { type: "diff.request", sessionId: a.id })
    const diffB = await handleCommand(c.manager, { type: "diff.request", sessionId: b.id })
    const ev = (r: typeof diffA) => {
      const m = r[0]
      if (m?.kind !== "event" || m.event.type !== "diff.snapshot") throw new Error("no snapshot")
      return m.event
    }
    expect(ev(diffA).files.map((f) => f.path)).toEqual(["a.txt"])
    expect(ev(diffA).branch).toBe(a.worktree?.branch)
    expect(ev(diffB).files.map((f) => f.path)).toEqual(["README.md"])
    expect(ev(diffB).base).toBe(b.worktree?.base)

    // Main checkout untouched: still on main, clean.
    expect(git(repo, "symbolic-ref", "--short", "HEAD").trim()).toBe("main")
    expect(git(repo, "status", "--porcelain").trim()).toBe("")
    await c.manager.shutdown()
  })

  test("multi-repo: each session's worktree comes from its own repo", async () => {
    const r1 = makeRepo("one")
    const r2 = makeRepo("two")
    const c = setup({ one: r1, two: r2 })
    const s1 = await createWt(c, "one")
    const s2 = await createWt(c, "two")
    const branch1 = s1.worktree?.branch ?? ""
    const branch2 = s2.worktree?.branch ?? ""
    expect(branches(r1)).toContain(branch1)
    expect(branches(r1)).not.toContain(branch2)
    expect(branches(r2)).toContain(branch2)
    expect(git(dirOf(c, s1.id), "rev-parse", "--git-common-dir").trim()).toBe(join(r1, ".git"))
    await c.manager.shutdown()
  })

  test("teardown removes a clean worktree and keeps its branch", async () => {
    const repo = makeRepo()
    const c = setup({ p: repo })
    const s = await createWt(c, "p")
    const dir = dirOf(c, s.id)
    const ended = await c.manager.closeSession(s.id)

    expect(existsSync(dir)).toBe(false)
    expect(branches(repo)).toContain(s.worktree?.branch ?? "")
    expect(ended.worktree).toEqual({
      worktree: "removed",
      branch: s.worktree?.branch ?? "",
      uncommittedFiles: 0,
    })
    expect(c.ended).toEqual([ended])
    expect(c.store.listWorktrees()).toEqual([])
    expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(1)
  })

  test("a dirty worktree is kept on close, and the user is told", async () => {
    const repo = makeRepo()
    const c = setup({ p: repo })
    const s = await createWt(c, "p")
    const dir = dirOf(c, s.id)
    writeFileSync(join(dir, "wip.txt"), "unsaved work\n")
    writeFileSync(join(dir, "README.md"), "edited\n")

    const ended = await c.manager.closeSession(s.id)
    expect(existsSync(join(dir, "wip.txt"))).toBe(true)
    expect(ended.worktree?.worktree).toBe("kept")
    expect(ended.worktree?.uncommittedFiles).toBe(2)
    expect(c.store.listWorktrees()[0]?.state).toBe("kept")

    const msg = sessionClosedMessage(ended)
    expect(msg.kind).toBe("session.closed")
    if (msg.kind === "session.closed") {
      expect(msg.worktree).toBe("kept")
      expect(msg.message).toContain(s.worktree?.branch ?? "?")
      expect(msg.message).not.toContain(c.root) // no host paths
    }
  })

  test("prune on start removes clean orphans and keeps dirty ones", async () => {
    const repo = makeRepo()
    const store = new HostStore(":memory:")
    store.approveProject({ id: "p", label: "p", absPath: repo })
    const root = join(tmp("rmx-wt-"), "worktrees")

    // "Previous run": two sessions, host dies without closing them.
    const before = new WorktreeManager(store, { root })
    const clean = await before.create("p", repo)
    const dirty = await before.create("p", repo)
    writeFileSync(join(dirty.record.dir, "wip.txt"), "x\n")

    // "Restart".
    const after = new WorktreeManager(store, { root })
    const result = await after.pruneOnStart()
    expect(result.removed).toBe(1)
    expect(result.kept.map((k) => k.branch)).toEqual([dirty.record.branch])
    expect(existsSync(clean.record.dir)).toBe(false)
    expect(existsSync(join(dirty.record.dir, "wip.txt"))).toBe(true)
    expect(branches(repo)).toEqual(
      expect.arrayContaining(["main", clean.record.branch, dirty.record.branch]),
    )
  })

  test("prune on start forgets a worktree whose folder was deleted by hand", async () => {
    const repo = makeRepo()
    const store = new HostStore(":memory:")
    const root = join(tmp("rmx-wt-"), "worktrees")
    const wt = await new WorktreeManager(store, { root }).create("p", repo)
    rmSync(wt.record.dir, { recursive: true, force: true })
    const result = await new WorktreeManager(store, { root }).pruneOnStart()
    expect(result.removed).toBe(1)
    expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(1)
  })

  test("concurrent creates on one repo serialize and all succeed", async () => {
    const repo = makeRepo()
    const c = setup({ p: repo }, 10)
    const sessions = await Promise.all(Array.from({ length: 6 }, () => createWt(c, "p")))
    const names = new Set(sessions.map((s) => s.worktree?.branch))
    expect(names.size).toBe(6)
    expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(7)
    await c.manager.shutdown()
  })

  test("concurrent creates can't overshoot the session limit", async () => {
    const repo = makeRepo()
    const c = setup({ p: repo }, 2)
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => createWt(c, "p")))
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2)
    const rejected = results.filter((r) => r.status === "rejected")
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(SessionRejection)
    }
    expect(c.manager.activeCount).toBe(2)
    await c.manager.shutdown()
  })

  test("a non-approved project is rejected before any git runs", async () => {
    const repo = makeRepo()
    const c = setup({ p: repo })
    await expect(
      c.manager.createSession({ projectId: repo, harnessType: "mock", worktree: true }),
    ).rejects.toBeInstanceOf(SessionRejection)
    await expect(
      c.manager.createSession({ projectId: "../../etc", harnessType: "mock", worktree: true }),
    ).rejects.toBeInstanceOf(SessionRejection)
    expect(branches(repo)).toEqual(["main"])
  })

  test("a project that isn't a git repo can't use a worktree", async () => {
    const plain = tmp("rmx-plain-")
    const c = setup({ plain })
    expect((await c.manager.capabilities()).projects[0]?.worktrees).toBe(false)
    await expect(createWt(c, "plain")).rejects.toThrow("not a git repository")
  })

  test("a worktree root inside the project is refused", async () => {
    const repo = makeRepo()
    const store = new HostStore(":memory:")
    const wt = new WorktreeManager(store, { root: join(repo, ".wt") })
    expect(wt.overlapping([repo])).toEqual([repo])
    expect(await wt.supports(repo)).toBe(false)
    await expect(wt.create("p", repo)).rejects.toThrow("overlaps")
    expect(branches(repo)).toEqual(["main"])
  })

  test("worktree sessions are opt-in; a plain session behaves as before", async () => {
    const repo = makeRepo()
    const c = setup({ p: repo })
    expect((await c.manager.capabilities()).projects[0]?.worktrees).toBe(true)
    const s = await c.manager.createSession({ projectId: "p", harnessType: "mock" })
    expect(s.worktree).toBeUndefined()
    expect(c.store.listWorktrees()).toEqual([])
    const ended = await c.manager.closeSession(s.id)
    expect(ended.worktree).toBeUndefined()
  })

  test("worktree: true without a WorktreeManager is refused", async () => {
    const store = new HostStore(":memory:")
    store.approveProject({ id: "p", label: "p", absPath: makeRepo() })
    const manager = new HostSessionManager(store)
    manager.register(new MockAgentAdapter({ seedSession: false }))
    await expect(
      manager.createSession({ projectId: "p", harnessType: "mock", worktree: true }),
    ).rejects.toBeInstanceOf(SessionRejection)
  })
})
