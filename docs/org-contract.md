# Org model contract for multiplayer (#141): proposal

**Status:** a proposal, not an implementation. It is the contract between the
collaborative-UI sub-PR (presence, comments, shared steering, already built)
and the org/scoping sub-PR (orgs, membership, auth, DB, Ably channel scoping,
not built yet). Nothing in here changes today's behaviour. Every name below is
a suggestion and open to change.

Background: [`beta-architecture.md`](beta-architecture.md) §8.1 (approvals and
the sender policy) and §8.2 (presence and comments).

---

## 1. What exists today

- **Channels:** `openremote:user:{userId}:host:{hostId}:control`. The host and
  all of the user's browsers share this single channel, and every session's
  events travel on it.
- **Token:** `/api/ably/token` grants `openremote:user:{userId}:*` and
  `openremote:pair:*` (subscribe, publish, presence), with clientId
  `client:{userId}`, for 1 h.
- **Host authorization:** `FrameMeta.senderId` is the Ably `clientId`, which
  Ably stamps from the publisher's token so it can't be forged.
  `authorizeApprover(policy, senderId)` in `apps/host/src/approval-broker.ts`
  allows `client:{owner}`, `mcp:{owner}`, or an unidentified root-key holder.
- **Collab seams waiting for the org model:**
  - **Host:** the `CollabHub` option
    `authorize(sessionId, senderId) → {ok} | {ok:false, reason}`
    (`apps/host/src/collab-hub.ts`). It defaults to the approval policy above.
    `userIdFor(policy, senderId)` maps `client:X` / `mcp:X` to `X`.
  - **Web:** the `SessionMembersProvider` interface
    (`apps/web/src/lib/session-members.tsx`), with `selfLabel`,
    `describeViewer`, `describeAuthor`, `canComment`, `canSteer` and
    `canApprove`. The only implementation today is `singleUserMembers`, where
    everyone is "You". `<SessionMembersRoot provider={…}>` accepts an org
    implementation.

## 2. Org and membership data the UI expects

The UI needs a small read model. Where it lives (Postgres tables, API shape) is
the org sub-PR's call. Per CLAUDE.md §3, store metadata only: no paths or
secrets.

```ts
type Org = { id: string; name: string }
type OrgRole = "owner" | "admin" | "member" | "viewer"
type OrgMember = {
  orgId: string
  userId: string
  role: OrgRole
  displayName: string      // for presence chips / comment authors
  avatarUrl?: string       // optional; UI falls back to initials
}
// A host is shared with exactly one org (or stays personal).
type HostGrant = { hostId: string; orgId: string | null; ownerUserId: string }
```

Endpoints the web client would call. The names are suggestions.

- `GET /api/orgs`: the orgs I belong to, with my role in each.
- `GET /api/orgs/{orgId}/members`: `OrgMember[]`, used to resolve `userId` →
  `displayName` for presence and comments.
- `GET /api/hosts`: already exists. Each host would gain `orgId` and `myRole`.

How these map onto `SessionMembersProvider`:

| Method | Org implementation |
|---|---|
| `selfLabel()` | `${me.displayName} · ${device}` |
| `describeViewer(m, myViewerId)` | "You (this tab)" / "You · device" when `m.userId === me`, otherwise `members[m.userId].displayName` |
| `describeAuthor(a)` | the same lookup by `a.userId`; fall back to `a.label` (marked as unverified) |
| `canComment` | role ∈ owner, admin, member, viewer |
| `canSteer` | role ∈ owner, admin, member |
| `canApprove` | role ∈ owner, admin (see §6) |

Display names must come from this lookup, not from the self-declared `label`
on the wire. `label` stays a device hint only.

## 3. Channel naming and scoping the UI assumes

The collaborative UI doesn't care about channel names. It only needs every
member of the org who may see a host to share **one** channel with that host.
Suggested scheme:

```
openremote:org:{orgId}:host:{hostId}:control      # org-shared host
openremote:user:{userId}:host:{hostId}:control    # personal host (unchanged)
```

- **Token capability:** `openremote:org:{orgId}:*` for each org the user
  belongs to, plus today's user and pair scopes.
- **clientId must stay `client:{userId}`.** The host's authorization depends on
  it.
- The `controlChannel(hostId, userId)` helper in `packages/protocol/src/channels.ts`
  gains an org variant. The host subscribes to the org channel when its
  `HostGrant.orgId` is set.
- **Granularity:** every session of a host is visible to everyone on that
  host's channel. If per-session sharing is wanted (some sessions private to
  one member), session events must move to per-session channels with their own
  capability. That is a bigger change and out of scope here.
- **Revocation:** Ably tokens live 1 h. A member who is removed can still
  *subscribe* until their token expires, although the host's checks (§5) stop
  them *acting* immediately. Use a short TTL for org capabilities or Ably token
  revocation.

## 4. Authorization rules for presence, comments and steering

| Action | Who | Where it's enforced |
|---|---|---|
| See a session (events, presence, comments) | any org member with access to the host | Ably capability (channel scoping) |
| Appear in presence (`presence.update` / `leave`) | any member | host (`authorize`) |
| `comment.post` (humans only) | owner, admin, member, viewer | host |
| `comment.post` with `toAgent: true` | owner, admin, member | host. Proposal: a viewer's comment is stored with `toAgent: false` |
| `prompt.send`, `session.abort`, `session.create` | owner, admin, member | host. **Today these commands aren't sender-gated at all**; that needs fixing before orgs ship |
| `permission.respond`, `checkpoints.set` | owner, admin | host (`authorizeApprover`) |
| `comments.list` | any member | host |

Two consequences are worth calling out:

- `prompt.echo` broadcasts every steering prompt (redacted) to everyone on the
  channel. In an org, teammates will see each other's prompts. That is
  intended, but it is a visibility change.
- Comments are in memory on the host: a ring of 200 per session, lost on
  restart. A durable history, if wanted, belongs in the org sub-PR's DB.
  Storing comment text there is user content, not secrets, but it is a change
  to the "metadata only" stance in §3 and needs a decision.

## 5. What the host must enforce

Channel scoping only decides who can *read*. Every write is judged on the host:

1. **Identity from the transport.** Take identity only from
   `FrameMeta.senderId`, never from frame fields. Map `client:{uid}` and
   `mcp:{uid}` to `uid`.
2. **Membership and role.** Check membership and role for every collab and
   steering command. The host needs the member list for its org. Proposed
   design:
   - The host fetches `GET /api/hosts/{hostId}/members` using its host
     credential.
   - It caches the result for 60 s, refreshes once when it sees an unknown
     sender, and drops stale entries.
   - It **fails closed**: when membership can't be loaded, only the owner is
     allowed.
3. **Implement the seams.** Plug the check into `CollabHub`'s `authorize`
   option and `ApprovalPolicy` (a new `{kind:"org", orgId, roles}` variant),
   and extend it to `prompt.send`, `session.abort` and `session.create` in
   `command-handler.ts`.
4. **Keep what's already enforced:**
   - redaction of comment, label and echo text
   - comments at most 2000 characters, history of 200
   - 20 posts per minute per user per session
   - viewer caps of 50 per session and 10 per user
   - the agent queue cap of 20 comments / 8000 characters
   - control characters stripped from labels
   - a rejected command emits nothing
5. **Never trust the client for agent-bound text.** The host composes the
   agent's follow-up turn itself, and comments are quoted as teammate comments
   with their author.

## 6. How team approvals would work later

#140 approvals stay owner-only in this PR. With orgs:

- Add an `ApprovalPolicy` variant, e.g.
  `{kind:"org", orgId, approverRoles:["owner","admin"]}`.
  `authorizeApprover` looks up the sender's role.
- **First answer wins.** The broker already rejects a second answer for the
  same `permissionId` (closed IDs) and emits a single `permission.resolved`.
  Add `resolvedBy {userId}` to that event so the UI can show "Approved by
  Alex".
- Optionally, a per-session "approvers" list for sessions that need a specific
  person.
- The web side already calls `SessionMembersProvider.canApprove`. The org
  implementation returns the role check, and the permission card hides its
  buttons for non-approvers. That UI gating is cosmetic; the host check is the
  real one.

## 7. Open questions for the org sub-PR

1. Is a host shared with one org, or with several?
2. Should viewers be able to send comments to the agent? This proposal says no.
3. Should comment history persist in Postgres? This proposal says not yet.
4. What TTL should org-scoped Ably tokens have, and should removing a member
   revoke tokens?
5. Do per-session private sessions inside a shared host need to be possible?
