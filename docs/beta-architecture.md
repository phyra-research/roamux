# roamux — Beta / V1 Architecture (design of record)

This is the **target** architecture we are building toward. It is the design of
record derived from the *Design Notes* and the *Beta TDD (v0.2)*, mapped onto the
code that exists in this repo today.

- For **what runs today**, see [`architecture.md`](architecture.md) — the V0
  as-built record. Do not confuse the two: this document describes intent, not
  shipped code.
- The V0 → Beta move is an **evolution along seams we already drew**, not a
  rewrite. §3 and §14 explain exactly which existing pieces change and how.

> **Product statement we are building toward**
>
> Run agents on your machines. Access them from anywhere.
>
> ```
> HOST + WORKSPACE + AGENT         = SESSION
> SESSION + AUTHENTICATED CLIENT   = REMOTE CONTROL
> ```

---

## 1. The reframe: from "phone remote" to "remote runtime + control plane"

V0 was implicitly *a phone remote for one OpenCode instance*. The beta reframes
this to **a remote runtime and control plane for agent sessions that execute on
machines the user owns**. Two decisions carry the whole design:

1. **A session is `HOST + WORKSPACE + AGENT`.** You choose *where* work runs,
   *which* local workspace, and *which* agent — and get a session.
2. **The session belongs to the host, not the client.** This is load-bearing.
   Once sessions are host-owned and daemon-supervised, device-switching,
   reconnect-resume, "close the phone and it keeps working," and multi-device
   control all fall out for free instead of being bolted on.

Clients (phone, tablet, browser, another laptop) are **interchangeable control
surfaces**. Hosts are **execution targets**. Sessions **persist independently of
any client**.

```mermaid
flowchart TB
  subgraph clients["CLIENTS — replaceable control surfaces"]
    P["📱 Phone"]
    T["Tablet"]
    W["Browser"]
    L["Laptop"]
  end
  subgraph cloud["OPENREMOTE CLOUD — control plane"]
    API["API: auth · host/session registry · Ably token issuance"]
    ABLY["Ably (transport): realtime · durable sessions · history · presence"]
    PG[("Postgres: metadata only")]
    API --- PG
  end
  subgraph hosts["USER HOSTS — execution"]
    H1["MacBook Pro daemon"]
    H2["Mac Mini daemon"]
    H3["Linux box daemon"]
  end
  P --> API
  T --> API
  W --> API
  L --> API
  P <--> ABLY
  W <--> ABLY
  H1 <-->|outbound only| ABLY
  H2 <-->|outbound only| ABLY
  H3 <-->|outbound only| ABLY
  API -. issues scoped tokens .-> ABLY
```

---

## 2. Non-goals for beta (scope discipline)

The plan is unusually disciplined about what beta is **not** — and the lines are
drawn in the right places. Deferred, on purpose:

- **Automatic workspace provisioning** (choose a GitHub repo → clone → checkout →
  install deps → run on an arbitrary host). Beta's "any host" means *any host
  that already has the repo locally and approved*. This keeps the system simple
  and safe.
- **A new coding agent / model runtime / harness** — we integrate, never build.
- **Our own globally distributed realtime infra** — use Ably; revisit only if
  cost/control/enterprise needs justify it.
- **Native iOS/Android apps** — mobile-first web/PWA first.
- **Reliable attach-to-existing-terminal** — beta uses *daemon-owned* sessions;
  terminal attachment is a later compatibility feature.
- **Enterprise RBAC/SSO/SCIM/audit exports**, P2P/WebRTC, Wake-on-LAN,
  cross-host workload routing, multi-agent orchestration.

The through-line: *defer everything not required to put this in ~10 developers'
hands — but don't architect yourself into a corner on what you deferred.*

---

## 3. Abstraction boundaries: one seam becomes three

V0 ships **one** clean seam (`AgentAdapter`). Beta adds **two more**, one on each
side, plus a lifecycle owner. This is the most important section.

```mermaid
flowchart LR
  C["Client"] <-->|Envelope| TR["Transport"]
  TR <-->|Envelope| PROTO["roamux protocol<br/>(Zod)"]
  PROTO <--> HA["HarnessAdapter"]
  HA <--> RT["Agent runtime"]
  HSM["HostSessionManager<br/>owns process lifecycle"] --- PROTO
  HSM --- HA

  classDef seam fill:#1e3a5f,stroke:#60a5fa,color:#e0f2fe
  class TR,HA,HSM seam
```

**The rule that ties them together:** roamux owns the protocol, the session
lifecycle, and harness selection. A transport only carries messages; a harness
only runs the agent. **No transport-specific or harness-specific object ever
crosses the wire protocol.**

| Seam | Status | Responsibility | Implementations |
|---|---|---|---|
| **`Transport`** | Beta (new) | Move Envelopes. Connect/publish/subscribe/disconnect. | `LocalWebSocketTransport` (V0 relay socket, extracted) · `AblyTransport` (prod) · `RoamuxTransport` (future) |
| **`HarnessAdapter`** | V0 `AgentAdapter`, renamed | Drive one runtime; normalize its events to the protocol. | `OpenCodeAdapter` (works today) · `ClaudeCodeAdapter` (spike first) · `CodexAdapter` (later) · `MockAgentAdapter` (tests) |
| **`HostSessionManager`** | Beta (new) | Start/track/resume/terminate daemon-owned sessions; map `projectId`→local path; idempotent command handling. | one per host daemon |

```ts
interface Transport {
  connect(): Promise<void>
  publish(message: Envelope): Promise<void>
  subscribe(handler: (message: Envelope) => void): Promise<void>
  disconnect(): Promise<void>
}

interface HarnessAdapter {
  id: string
  displayName: string
  isInstalled(): Promise<boolean>
  start(input: { projectPath: string; initialPrompt?: string }): Promise<HarnessSession>
  resume?(externalSessionId: string): Promise<HarnessSession>   // best-effort, per harness
  sendPrompt(sessionId: string, text: string): Promise<void>
  interrupt(sessionId: string): Promise<void>
  respondToPermission(sessionId: string, permissionId: string, response: "allow" | "deny"): Promise<void>
  events(sessionId: string): AsyncIterable<AgentEvent>
  stop(sessionId: string): Promise<void>
}
```

---

## 4. Domain model

```mermaid
flowchart TD
  U["User (account)"]
  U --> H1["Host: MacBook Pro"]
  U --> H2["Host: Home Mac Mini"]
  H1 --> P1["Project: openremote (approved)"]
  H1 --> P2["Project: janus (approved)"]
  P1 --> S1["Agent Session · Claude Code"]
  S1 --> R1["Run 001"]
  S1 --> R2["Run 002"]
  P2 --> S2["Agent Session · OpenCode"]
  H2 --> P3["Project: research (approved)"]
  P3 --> S3["Agent Session · OpenCode"]
```

**Terminology that matters:**

| Term | Meaning |
|---|---|
| **Host** | A computer running the roamux host daemon. One user → **many** hosts (no protocol-level limit; quotas are an app-layer entitlement). |
| **Project** | A host-local **approved** working directory. Clients reference `projectId`; the daemon maps it to the absolute path. Clients never send paths. |
| **Harness** | The local agent runtime for a session (Claude Code / OpenCode / Codex). UI says "Agent". |
| **Agent session** | Long-lived, daemon-owned, bound to one host + one project + one harness. |
| **Run** | One unit of work inside a session (usually one instruction). Sessions persist; runs come and go. |

> **Delta from V0:** V0 conflates *session* and *run*, and has no `hostId`/`Project`
> concept. Beta makes **session vs run** and **multi-host** first-class (see §5).

---

## 5. Transport & protocol

### 5.1 Envelope — evolves from V0

```ts
type Envelope<T> = {
  protocolVersion: 1
  messageId: string     // globally unique → idempotency + tracing
  userId: string        // NEW vs V0
  hostId: string        // NEW vs V0 — multi-host is first-class
  sessionId?: string
  runId?: string        // NEW vs V0 — session/run split
  sequence?: number     // kept: transport-independence + UI reconstruction
  timestamp: number
  message: T
}
```

The routing header (`protocolVersion`, `hostId`, `sessionId`, `messageId`) stays
**visible** so a transport can route; the `message` body is designed so an
**encrypted payload** (§13.3) can be introduced later without changing routing.

### 5.2 Commands (the entire remote-control surface)

`prompt.send` · `session.create(projectId, harnessType, initialPrompt, checkpoints?, worktree?)` ·
`run.cancel` · `permission.respond(allow|deny, feedback?)` · `checkpoints.set` ·
`session.refresh` · `diff.request` · `session.close` (as built, #137 — see §6.1) ·
`review.submit` (#143 — see §8.3).

### 5.3 Events

`host.status` · `session.started` · `run.started` · `assistant.delta` ·
`assistant.message` · `tool.started`/`tool.completed` · `file.changed` ·
`permission.requested` · `permission.resolved` · `checkpoints.updated` ·
`run.completed`/`run.failed` · `session.snapshot`.

### 5.4 Channels (Ably) — host control vs session activity

```
openremote:user:{userId}:host:{hostId}:control    # presence, capabilities, session list, session.create
openremote:user:{userId}:host:{hostId}:session:{sessionId}  # prompts, runs, tools, permissions, diffs
```

### 5.5 Ordering & idempotency

- Every command has a unique `messageId`; the host keeps a **processed-message
  cache** so a redelivered command never repeats a destructive action.
- **Permission responses are idempotent** — once terminal, repeated responses
  return the existing result.
- Keep `sequence` in the roamux event model even if Ably serials suffice —
  it keeps the transport replaceable.

---

## 6. Session & run lifecycle

```mermaid
stateDiagram-v2
  [*] --> REQUESTED
  REQUESTED --> STARTING
  STARTING --> ACTIVE
  ACTIVE --> WAITING_FOR_APPROVAL
  WAITING_FOR_APPROVAL --> ACTIVE
  ACTIVE --> IDLE
  ACTIVE --> INTERRUPTED
  ACTIVE --> FAILED
  IDLE --> ACTIVE
  IDLE --> ENDED
  INTERRUPTED --> [*]
  FAILED --> [*]
  ENDED --> [*]
```

The session is daemon-owned; **phone disconnects do not end it**. A second device
can join without restarting the harness (§9 late-join).

### 6.1 Parallel sessions (#137, as built)

A host runs **N sessions at once**. `HostSessionManager` owns the set:

- **Ownership & routing.** Each live session is tracked together with the harness
  adapter that runs it, and `prompt.send`, `session.abort`, `permission.respond` and
  `diff.request` go to *that* adapter. There is no "primary adapter". A command that
  names a session this host doesn't own is refused before any harness sees it.
  Sessions a harness already knows about (OpenCode's existing sessions, for example)
  are adopted when the list is read.
- **Multiplexed event pump.** `manager.events()` merges every adapter's stream into
  per-session queues. It drains them round-robin, so one chatty session can't starve
  the others, and each session's events keep their order. The relay pump then adds
  run ids and **per-session** `sequence` numbers (1, 2, 3, … with no gaps per session),
  even though all sessions share one control channel.
- **Limits.** `HOST_MAX_SESSIONS` (default 8) caps how many sessions *this daemon
  started* can be live at once. Adopted sessions, such as an OpenCode history, are
  listed and controllable but don't take a slot, so a long history never blocks new
  work. A `session.create` over the cap is refused with
  `command.rejected { reason: "limit" }`. Each session's event queue is capped by
  `maxQueuedEventsPerSession` (default 1000, oldest dropped and counted), and all of a
  session's state is deleted when it ends.
- **Ending one session.** `session.close` stops the session's run, makes its harness
  release its process (Claude Code and Codex SIGTERM that session's subprocess; OpenCode
  sessions share one localhost `opencode serve`, so the run is aborted), and frees the
  slot. Other sessions are untouched. `session.abort` still only stops the current run.
- **Crash cleanup.** A failed run (non-zero exit) marks only that session `error`. If a
  harness's whole event stream dies, its sessions get `agent.failed` and are released,
  and the other harnesses keep pumping. `shutdown()` and the process `exit` hook close
  every session, so no agent subprocess is left orphaned.
- **Live list.** Whenever a session starts, ends or changes status, the host pushes
  `sessions.snapshot` and `host.state` (`activeSessions`/`maxSessions`).

**Protocol additions** are carried in the existing v1 envelope, and every one of them is
Zod-validated wherever it crosses a trust boundary. CLAUDE.md §2 puts versioning on the
envelope (`protocolVersion`), not on each message, so these additions do not bump it:
`session.close` (command), `command.rejected` (host → client, forwarded by the relay;
only messages the host wrote itself, never raw harness errors) and optional
`HostInfo.maxSessions`. Older peers stay safe. An unknown `kind` or command fails
`parseWith` and the frame is dropped, and an old host simply ignores `session.close`.

### 6.2 Per-session git worktrees (#138, as built)

A session can run in **its own git worktree on its own branch**, so parallel sessions
on one repo don't share files and each one has a clean diff. It is opt-in per session
(the New Session **Isolated branch** toggle → `session.create { worktree: true }`).

- **Where.** `WorktreeManager` (`apps/host/src/worktrees.ts`) creates
  `<HOST_WORKTREE_DIR>/<projectId>/<key>` (default `~/.roamux/worktrees`) with
  `git worktree add -b roamux/s-<key> <dir> <HEAD sha>`. `<key>` is 8 random hex chars.
  The folder must be outside every approved repo. A project that overlaps it, isn't a
  git repo, or has no commits advertises `ProjectInfo.worktrees: false` and refuses
  `worktree: true`. With several approved repos (`HOST_PROJECTS`), each session's
  worktree comes from its own project's repo. A project approved at a subdirectory
  runs the agent in the same subdirectory of the worktree.
- **Base.** The branch is cut from the main checkout's **HEAD commit**, so uncommitted
  changes in your checkout are *not* in the worktree. Commit them first if the agent
  needs them.
- **Diff.** `diff.request` for a worktree session is computed by the host: the
  worktree (commits on the branch, uncommitted edits and untracked files) against the
  base commit. `diff.snapshot` carries `branch` and `base` (e.g. `main@1a2b3c4`).
- **Teardown.** When the session ends (`session.close`, a harness crash, or host
  shutdown), the host waits for the agent to exit, then runs `git status`. A clean
  worktree is removed with `git worktree remove` (no `--force`), and **the branch
  is kept**. A worktree with uncommitted changes is **never deleted**: it stays on
  disk, and the client gets `session.closed { worktree: "kept", branch, uncommittedFiles }`,
  which the UI shows. Commit it on the branch or delete it by hand.
- **Prune on start.** No session survives a restart, so the host re-checks every
  recorded worktree at startup with the same rule (clean → removed, dirty → kept and
  logged) and runs `git worktree prune` for folders deleted by hand.
- **Safety.** Only argv `execFile` git runs, and no client input reaches argv or a
  path: projects resolve through the approved table, and keys and branches are
  host-generated and re-checked. Every worktree path is asserted to be under the root.
  `worktree add/remove/prune` are serialized per repo (git's index and ref locks). The
  host never pushes, never uses `--force`, never stashes or checks out in the main
  repo, and never touches any branch other than the session's own. The one deletion
  is `git branch -d` of a just-created branch whose harness failed to start.
- **Wire.** All additions are optional v1 fields: `session.create.worktree`,
  `ProjectInfo.worktrees`, `AgentSession.worktree { branch, base }`,
  `diff.snapshot.branch/base` and the new `session.closed` kind. A worktree session's
  `projectPath` is dropped, so no absolute host path is sent. Old clients strip the
  fields and drop the unknown kind. New clients only offer the toggle when the host
  advertises it, so an old host is never asked for a worktree it would silently ignore.
- **Accumulation.** Kept worktrees and `roamux/s-*` branches pile up until you delete
  them (`git worktree remove`, `git branch -d`). A cleanup command is a follow-up.

---

## 7. Create-a-session flow

```mermaid
sequenceDiagram
  participant C as Client (any device)
  participant API as roamux API
  participant TR as Transport (Ably)
  participant D as Host daemon
  participant HSM as HostSessionManager
  participant HA as HarnessAdapter
  participant RT as Agent runtime

  C->>API: authenticated session.create(hostId, projectId, harnessType, prompt)
  API->>API: verify ownership + entitlement
  API->>TR: route to host control channel
  TR->>D: session.create
  D->>D: validate projectId + harnessType are locally APPROVED
  D->>HSM: create + own session
  HSM->>HA: start(projectPath, initialPrompt)
  HA->>RT: launch runtime (localhost only)
  RT-->>HA: events + permission requests
  HA-->>D: normalized AgentEvents
  D-->>TR: events (session-tagged, sequenced)
  TR-->>C: live stream (and any later device)
```

The daemon validates locally: a client asks to "start agent X in **approved**
project Y", never "run command Z" or "use path /any/path".

---

## 8. Permission flow (the headline feature)

```mermaid
sequenceDiagram
  participant RT as Agent runtime
  participant D as Host daemon
  participant TR as Transport
  participant C as Client

  RT-->>D: permission needed (id, description, tool, sanitized input)
  D-->>TR: permission.requested
  TR-->>C: ⚠ "Agent wants to run: bun test  [Deny] [Allow]"
  C->>TR: permission.respond(permissionId, allow|deny)  (idempotent)
  TR->>D: forward
  D->>RT: resume / abort
  RT-->>D: continues → events → run.completed
```

The permission object carries a stable `permissionId`, human-readable
description, tool/action class, and **sanitized** structured input. The phone
never sends arbitrary shell text as an approval.

### 8.1 Structured approvals & checkpoints (#140)

**What the user sees.** `permission.requested` carries an optional `action`:
`command {command}`, `file_edit {path, diff}`, `plan {steps}`, or
`other {summary}`. It also carries `checkpoint` (`plan | file_write | command`)
when a roamux checkpoint caused the pause, and `expiresAt`. Paths are
project-relative. Every string, including the legacy `input`, is **redacted on
the host** before it is sent (`apps/host/src/redact.ts`). Redaction covers
secret-named `NAME=value`, auth headers, `--token`-style flags, URL credentials,
known token formats, PEM keys, and the literal values of the host's own
secret-named env vars. It is a best-effort safety net, not a guarantee.

**What the user can answer.** `permission.respond` is `allow`, `deny`, or
`deny` + `feedback` ("do X instead", ≤ 4000 chars). Feedback is not a third
response value. It declines the action, and once the current run ends the host
sends the text to the agent as its **next turn**:
`ApprovalBroker.flushFeedback` calls `adapter.sendPrompt`. This works for every
harness without changing it. `permission.resolved` echoes `feedback` and a
`reason`: `user | timeout | session_stopped`.

**Checkpoints.** `checkpoints.set {plan, fileWrite, command, timeoutMs?}` (also
optional on `session.create`) is per session and off by default. The host
replies `checkpoints.updated {checkpoints, supported}`. Enforcement lives in
the adapter via the optional `HarnessAdapter.setCheckpoints`:

| Harness | Checkpoints | Structured preview |
|---|---|---|
| Mock | enforced (plan / file write / command) | yes |
| OpenCode | not yet → `supported: false` | yes (bash command, edit diff) |
| Claude Code, Codex | `supported: false` (no approval bridge) | n/a |

**Never hangs.** The host-side `ApprovalBroker` (keyed by `sessionId`) owns
every pending approval:
- An approval left unanswered is auto-denied after `APPROVAL_TIMEOUT_MS`
  (default 10 min, clamped 10 s–1 h; per-session `timeoutMs` overrides it),
  with `reason: "timeout"`.
- `session.abort`, the end of a run, and host shutdown settle any pending
  approvals as `session_stopped`.
- A stale, duplicate or cross-session `permissionId` is rejected.

**Who may answer.** Approval responses and `checkpoints.set` go through a
per-transport policy. The sender comes from `FrameMeta.senderId`, the Ably
`clientId` that Ably stamps from the publisher's token, never from the frame
itself.

| Host | Policy |
|---|---|
| Linked Ably host (`roamux login`) | `client:{ownerUserId}` (browser), `mcp:{ownerUserId}` (owner's MCP), or unidentified (server-side key holder) |
| Unlinked Ably pairing channel | **rejected**: every signed-in user can reach `openremote:pair:*`. Approvals time out to deny; link the host to approve remotely. |
| WS relay on loopback | allowed (local dev) |
| WS relay off loopback | **rejected**: any pairing-token holder could answer |

**Compatibility.** `protocolVersion` stays **1**. `docs/architecture.md` defines
a bump as an explicit breaking change, and nothing here breaks a v1 parser:
- New fields are optional, so an older peer's Zod strips them.
- `permission.resolved.response` is still `allow|deny`.
- An old host receiving `deny + feedback` just denies.
- An old host drops the unknown `checkpoints.set` frame, and the UI shows "not
  supported".

`packages/protocol/src/approval.test.ts` checks each new shape against frozen
v1 schemas.

### 8.2 Presence, comments and shared steering (#141, collaborative UI)

Several viewers can watch and steer one session, see who is there, and leave
comments, some of which go to the agent. This sub-PR builds the collaborative
layer only. Today every viewer is the signed-in user on another tab or device,
because channel scoping is unchanged. The org model (orgs, membership, channel
scoping) is a separate sub-PR; [`org-contract.md`](org-contract.md) is the
proposal it plugs into.

**Host-mediated.** Clients send commands, and the host's `CollabHub`
(`apps/host/src/collab-hub.ts`, keyed by `sessionId`) authorizes the sender,
redacts, caps, and re-emits events. Those events reuse the existing `event`
envelope, so neither the WS relay nor the Ably transport changes. Ably's own
presence API is not used, because the host is the only party that can enforce
who is present.

| Client → host | Host → everyone on the session |
|---|---|
| `presence.update {viewerId, state: viewing\|steering, label?}`, a heartbeat every 20 s | `presence.snapshot {members}` whenever the member list changes; a viewer expires after 45 s of silence |
| `presence.leave {viewerId}` | `presence.snapshot` |
| `comment.post {text ≤ 2000, anchor?: session\|plan_step, toAgent}` | `comment.added {comment}` |
| `comments.list` (late-join catch-up) | `comments.snapshot` + `presence.snapshot` |
| `prompt.send` (gains an optional `viewerId`) | `prompt.echo {commandId, author, text}`, so other viewers see who steered |

- **Identity.** `author.userId` is derived from `FrameMeta.senderId`
  (`client:{uid}` / `mcp:{uid}`), never from the frame. `label` is a
  self-declared display hint. It is capped at 64 characters, stripped of control
  characters, and never used to authorize anything. `viewerId` only tells one
  user's tabs apart.
- **Who may join or comment.** Today this is the same policy as approvals
  (§8.1): the owner's own devices on a linked host, or loopback WS. Unlinked
  pairing channels and off-loopback relays are rejected. A rejected command
  emits nothing.
- **Caps.** Comments are at most 2000 characters, and the host keeps a history
  of 200 per session. Each user may post 20 comments per minute per session. At
  most 50 viewers per session and 10 per user. The agent queue holds at most 20
  comments and 8000 characters; a comment over the cap is kept for humans with
  `delivery: "none"`.
- **Secrets.** Comment, label and echoed prompt text goes through the #140
  redactor on receipt. Teammates and the agent therefore only ever see the
  redacted text.
- **Comment to agent.** A `toAgent` comment is queued while a run is open. When
  the run ends, `ApprovalBroker.flushFeedback` takes the queue (through its
  `followUp` hook) and sends **one** next turn containing any #140 feedback plus
  the comments. Each comment is marked as a teammate comment with its author,
  and its body is indented so it can't pose as framing text. On an idle session
  the comment is sent at once. `comment.delivered` flips the UI badge from
  "queued" to "sent".
- **In memory only.** Presence, history and the queue are lost when the host
  restarts.
- **Approvals stay owner-only.** Team approvals are sketched in the org
  contract.

**Web.** `PresenceBar`, `CommentsPanel` (with a comment button on each plan
step) and attributed teammate prompts on the session page. Names and
permissions come from `SessionMembersProvider`
(`apps/web/src/lib/session-members.tsx`). The only implementation today is
single-user; the org model swaps in its own.

**Compatibility.** `protocolVersion` stays 1. The new variants are dropped
whole by older peers (`collab.test.ts` checks this against frozen schemas). An
older host ignores the commands, and the panel then says the host doesn't
support comments.

### 8.3 Review: plan + diff, inline comments, review-then-approve (#143)

The session page has a **Review** view. It shows the agent's plan (the pending
#140 `plan` approval, or a proposed `file_edit`) beside the session's diff (the
#138 per-session or worktree diff, with branch and base), one file at a time
with old and new line numbers. The user taps a diff line or a plan step to add
a draft comment, then submits the whole review in one step. The view opens by
itself when a plan or file-write approval arrives.

This adds no second comment system and no new auth path. Inline comments are
#141 comments with a new anchor kind. The verdict goes through the #140
`ApprovalBroker`. `ReviewCoordinator` (`apps/host/src/review.ts`) only
connects the two.

| Client → host | Host → everyone on the session |
|---|---|
| `diff.request` (unchanged) | `diff.snapshot`, where each file now carries `revision` (a sha256 of its path + patch, 16 hex) |
| `review.submit {viewerId, verdict: approve\|deny\|request_changes, permissionId?, comments: [{anchor, text}] ≤ 20, summary?}` | `comment.added` per comment, `permission.resolved`, then `review.submitted {reviewId, verdict, author, commentIds}` |
| `comment.post` with `anchor: {kind: "diff_line", path, line, side: old\|new, revision, base?}` | `comment.added` |
| `comments.list` | `comments.snapshot` (session and plan-step comments), then a second `comments.snapshot {append: true}` with the diff-line comments |

- **One step, all or nothing.** The host authorizes once, using the #141/#140
  policy. It then checks that `permissionId` is still pending and that the
  batch fits the agent queue (≤ 20 comments, ≤ 8000 characters). Only after
  that does it post the comments and answer the approval. A sender who fails
  authorization gets no events and causes no effect. An authorized review that
  can't be applied comes back as `command.rejected` and changes nothing.
- **Verdicts.**
  - `approve` allows the action; the comments follow as the next turn after
    the run.
  - `deny` denies the action.
  - `request_changes` denies with feedback (the summary, or a default line).
    The broker's existing `flushFeedback` then sends that feedback plus the
    queued comments as **one** next turn.
  - Without a pending approval, `request_changes` sends the review (with the
    summary as a session comment) as the agent's next instruction straight
    away when the session is idle.
- **What the agent reads.** Each diff-line comment names `path:line`, the side
  and the diff base. It quotes the redacted patch lines around the anchored
  line (±2 lines, at most 600 characters). When the file's revision has changed
  since the comment was written, the host marks it `[stale: …]` and quotes
  nothing. Staleness is judged against the last diff the host served. The UI
  shows the same check as an "outdated" badge.
- **Security.**
  - Anchor paths must be repo-relative: no leading `/` or `\`, no drive
    letter, no `..`.
  - Comment text, summaries, anchor labels and quoted diff lines go through
    the #140 redactor before they reach other viewers or the agent.
  - No host path is ever sent to a client.
  - The quoted context is computed and kept host-side; it never goes on the
    wire.

**Compatibility.** `protocolVersion` stays 1 (`review.test.ts` checks this
against frozen pre-#143 schemas).
- An older host drops `review.submit` and diff-line `comment.post` whole. It
  also sends no diff `revision`, so the UI keeps the diff read-only and leaves
  answering to the normal approval card.
- An older client drops `review.submitted` and the appended diff-line snapshot,
  but keeps the first snapshot. It only loses sight of diff-line comments.

---

## 9. Failure, recovery & late-join

| Failure | Expected behavior |
|---|---|
| Phone loses network | Agent continues; client reconnects and restores history → live. |
| Host loses network | Host shows offline/degraded; daemon retries (backoff). Remote commands rejected/queued with explicit semantics — **never duplicated** on reconnect. |
| Host sleeps | Transport drops; UI shows offline; on wake the daemon re-auths + reconnects. |
| Token expires | Daemon/SDK refreshes via the API without losing product state. |
| Daemon crashes | Service manager restarts it; `HostSessionManager` reloads the local registry and uses **per-harness resume where supported**, else marks `INTERRUPTED` (never blind-restart). |
| Harness exits | Session → `INTERRUPTED`/`FAILED`/`ENDED` by adapter-reported reason; other sessions continue. |
| Duplicate command | Idempotency cache returns the prior outcome. |

**Late join / device switch:** a client loads `session.snapshot` + history, then
transitions gaplessly to live. The daemon is authoritative for local runtime
state; the cloud session is authoritative for delivery/history.

---

## 10. Authentication & pairing

1. **User auth:** normal app auth for the web product; **GitHub** is the natural
   beta default (replaceable provider).
2. **Host authorization:** `roamux login` runs a **device authorization
   flow** → API creates a `HostRecord` and returns a renewable host credential →
   daemon exchanges it for **short-lived, scoped** Ably tokens → user can
   **revoke** a host from the web UI.
3. **Ably credential policy (must-have):** never embed an Ably API key in a
   browser or the host binary. The API signs short-lived JWTs scoping channel
   capabilities to the minimum the user/host needs.

---

## 11. Persistence & data minimization

- **Postgres (metadata only):** `users`, `hosts`, `host_projects` (label +
  status; **absolute path stays host-local**), `agent_sessions`, `session_runs`,
  `host_credentials`, `entitlements`, `audit_events`.
- **Ably (live/session layer):** live stream, prompts/run events within
  retention, presence, permission flow, transient run state.
- **Never mirrored to cloud:** repositories, local paths, credentials, env vars,
  raw terminal output. The host maps `projectId` → path locally.

---

## 12. Host lifecycle & sleep

The daemon runs as a **user-level background service** (macOS `launchd`, Linux
`systemd --user`; Windows later) — *no "keep a terminal open"*. It is the parent
supervisor for daemon-owned sessions, so the phone/web can disappear freely.

**Sleep is the biggest UX trap.** Beta offers an opt-in *"Keep this host awake
while an agent run is active"* (a platform power assertion held only while work
runs). This cannot override hard OS limits (lid-closed on battery may still
sleep) — so the UI must message *"your host is asleep"* clearly. See §15 risk R4.

---

## 13. Security model

### 13.1 Primary threats → controls

| Threat | Control |
|---|---|
| Stolen client token | Short TTL, scoped capabilities, revocation. |
| Cross-user channel access | Server-side ownership checks + per-user/per-host channel scoping. |
| Relay/transport visibility | Move toward app-level E2E (§13.3); never transmit secrets. |
| Command replay | Unique `messageId` + host idempotency cache. |
| Remote arbitrary shell | **No** `shell.exec` in the public protocol (§13.2). |
| Destructive agent action | Structured permission request + explicit human decision. |
| Lost/stolen host | Revocation; rotate credentials; future device keypair. |

### 13.2 Command allowlist as a security *type*, not a guideline

```
ALLOWED:   session.create(projectId, harnessType, initialPrompt)
           prompt.send · run.cancel · permission.respond · diff.request

NOT IN THE PUBLIC PROTOCOL (by design):
           shell.exec("…")   process.spawn("…")
           filesystem.read("/arbitrary/path")
           session.create(projectPath="/any/path")   ← paths are never client-supplied
```

Remote clients speak in `projectId` + `harnessType`, never filesystem paths or
shell strings. This closes the hole where "just start an agent" quietly becomes
arbitrary code execution.

### 13.3 E2E encryption path (fast-follow, not a beta blocker)

Acceptable to ship the first small beta on **TLS + strict authorization + data
minimization**, *provided* the envelope is pre-designed so encrypted payloads
drop in without changing routing:

```
routing header (visible):  protocolVersion, hostId, sessionId, messageId
payload (future E2E):       encrypted command/event body
```

---

## 14. Mapping to the current codebase (V0 → Beta delta)

| We have (V0) | Beta wants | Work |
|---|---|---|
| `AgentAdapter` + `OpenCodeAdapter` + `MockAgentAdapter` | `HarnessAdapter` (+ `ClaudeCodeAdapter`, `CodexAdapter`) | Rename/broaden interface; add `isInstalled`/`resume`/per-session `events` |
| `Bun.serve` WS relay | `Transport` iface + `LocalWebSocketTransport` + `AblyTransport` | Extract interface around existing WS; add Ably behind it |
| Host spawns/owns one OpenCode | `HostSessionManager` owning N sessions × N harnesses | Generalize lifecycle ownership |
| Shared bearer token pairing | GitHub login + `roamux login` device-auth + scoped Ably JWTs | Add API + Postgres + auth |
| Envelope `{deviceId, sessionId, sequence}` | `{userId, hostId, sessionId, runId, sequence}` | Add `hostId`/`runId`; keep `sequence` |
| Per-session sequence in SQLite | Ably serials + `sequence` + idempotency cache | Add processed-message cache |
| "phone remote" framing | Generic clients + multi-host | Framing + data-model change |

**Kept as-is:** the Zod-at-every-boundary discipline, the normalized event
vocabulary, per-session sequencing, and the "no harness object on the wire" rule.

---

## 15. Risks & the amendments we build with

These are the honest execution risks — mostly **not** architectural:

- **R1 — Claude Code harness is the biggest unknown.** OpenCode has a clean SDK +
  localhost server (proven). Claude Code's start/stream/interrupt/permission/**resume**
  via a stable local mechanism is *not* established. **Amendment:** keep
  **OpenCode** as the proving harness through the refactor; run
  `ClaudeCodeAdapter` as a **time-boxed de-risking spike**, not the critical path.
- **R2 — Cross-harness crash/resume is genuinely hard** and differs per runtime.
  The TDD is internally in tension (§13 "mark INTERRUPTED cleanly" vs §17
  acceptance asserting resume). **Amendment:** treat robust resume as
  **best-effort per adapter**, with clean `INTERRUPTED` as the honest default —
  not a beta gate.
  _P3 status:_ **client-side recovery is done** — a phone refresh / device
  switch / brief reconnect re-requests `sessions.list` and rehydrates from the
  host's snapshot (tested). **Daemon-restart resume is best-effort:** OpenCode
  sessions persist server-side, so `listSessions` re-surfaces them after a
  restart; the mock adapter and in-memory run state do not survive. Full
  gapless replay of missed events is the deferred M3 sequence-resume work.
- **R3 — Ably lock-in is deeper than "swap a byte pipe."** The `Transport`
  interface protects message-passing, but we lean on Ably *features* (durable
  sessions, history, presence). Leaving Ably later means **re-implementing a
  session/history/presence layer**, not just moving bytes. Build the seam honest;
  don't pretend the feature-set is free to replace.
- **R4 — Sleeping hosts** will generate most "why is it offline?" confusion. One
  checkbox + power assertion is necessary but insufficient; invest in crisp
  in-product "host is asleep" messaging.
- **R5 — Three overlapping recovery mechanisms** (`session.refresh`,
  `session.snapshot`, history hydration). Collapse to one clear recovery path.
- **R6 — Ably's browser build vs Next/webpack (found in P1).** Ably's prebuilt
  bundles use a `super(...args)` class-expression that webpack's parser rejects
  ("super outside method"), breaking `next build`. The **transport works**
  (host↔client proven over Ably headlessly); only bundling it into the web app
  is blocked. **Decision:** the web app stays on the relay WebSocket for P1; we
  wire browser-Ably in **P2** using `ably/react` + short-lived **token auth**
  (the setup accounts need anyway), not a raw API key in the bundle. The host +
  protocol Ably code (`AblyTransport`, `ably-node`, `ably-browser`) is done and
  tested and ships in P1.

---

## 16. Phased plan

```mermaid
flowchart LR
  P0["Phase 0<br/>Foundations refactor<br/>Transport iface · HarnessAdapter rename · hostId/runId · session/run split · idempotency"] --> P1["Phase 1<br/>AblyTransport<br/>phone-on-cellular ↔ home-host"]
  P1 --> P2["Phase 2<br/>Accounts + multi-host<br/>GitHub auth · roamux login · Postgres · scoped JWTs · host list"]
  P2 --> P3["Phase 3<br/>Agent beta<br/>HostSessionManager · session.create · OpenCode owns sessions · Claude Code spike ∥"]
  P3 --> P4["Phase 4<br/>Polish<br/>PWA · push-on-permission · sleep-prevention · diff viewer · revoke UI"]
```

Each phase ends at something demoable, and the V0 demo stays green through Phase 0.

**Immediate next three (from the TDD, adjusted per R1):**

1. Extract `Transport`; keep `LocalWebSocketTransport`; add `AblyTransport`;
   prove phone-on-cellular ↔ home-host.
2. Build `HostSessionManager` + `HarnessAdapter`; make `session.create` start &
   **own** a session — proven with **OpenCode**, with the **Claude Code adapter
   as a parallel spike**.
3. Build the phone **New Session** flow (host → approved project → agent →
   prompt → Start) + auth/host registration; verify strict two-host routing.

---

## 17. Beta "done" definition

> A developer can install and sign in once, leave the network, open a phone,
> choose a host + approved project + agent, start a **daemon-owned** session
> remotely, steer it, approve work, and recover from reconnects — **without
> understanding networking or keeping a terminal open.** Give it to ~10 developers.

---

## 18. Verified external assumptions (as of the TDD, 2026-09-01)

- **Ably AI Transport** — durable sessions outlive connections; reconnect/resume;
  multi-device share; human-in-the-loop approvals can wait in-session; ordered
  channel logs + history hydration.
- **Ably auth** — browser/mobile clients get short-lived server-signed tokens/JWTs
  (never embedded keys); capabilities scope publish/subscribe/history/presence.
- **OpenCode** — type-safe TS SDK controlling a local server defaulting to
  `127.0.0.1` — a clean `HarnessAdapter` target we can start/own without exposing
  it publicly. (Already proven in V0.)

---

## 19. Open questions

- Claude Code: which local API/SDK/CLI gives the most stable
  start/stream/interrupt/permission/**resume** while preserving the user's
  existing Claude Code auth? *(R1 spike answers this.)*
- Persist full agent conversation content in Ably history, or minimize to
  structured control/session events? What retention window; what must outlive it?
- How are approved projects registered — `roamux project add .`, first-run,
  or a local picker? (Clients reference `projectId`, never paths.)
- Which actions need **roamux-level** approval on top of each harness's own
  permission system?
- Exact per-harness resume contract after daemon crash / harness exit / reboot.
- What host limit (if any) should the beta UI show, given the architecture
  imposes none?
```
