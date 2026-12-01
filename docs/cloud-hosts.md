# Cloud hosts: provisioned daemons on sandboxes (#139)

A **cloud host** is an ordinary roamux host, the same daemon and protocol
you'd run on a laptop, running on a machine roamux provisions for you:
a local process, a Prime Intellect sandbox, or a Sailbox.

- It **dials out** like a laptop (§3.2 holds).
- It appears in `list_hosts` and the machine list like a laptop, with a
  **Cloud** pill.
- Teardown stops billing.

> Status: the seam, `LocalProvisioner`, CLI, API and UI are built and tested
> end to end locally. The Prime Intellect and Sail clients are built from the
> providers' public API docs and tested against fake HTTP servers only. **No
> real cloud machine has been created yet.** See [§7](#7-first-real-cloud-run-not-done-yet).

## 1. Trust tier: read this first

| | Laptop / `local` provider | `prime-intellect` / `sail` |
|---|---|---|
| Where your repo lives | your machine | **the provider's sandbox** |
| Where the agent runs | your machine | **the provider's sandbox** |
| Where your model key is used | your machine | **the provider's egress proxy** (from your own provider account) |
| Who can, in principle, see it | you | you **and the provider** |
| Billing | none | **your provider account**, until teardown |

Cloud mode is a **different trust tier**, so it is:
- **Opt-in.** `roamux cloud up --provider prime-intellect|sail` prints the
  warning above and needs a typed `yes`, or `--accept-third-party` when
  non-interactive.
- **Labelled.**
  - The machine list shows "☁ Cloud · Prime Intellect" plus a one-line
    third-party note.
  - MCP `roamux_list_hosts` returns `kind: "cloud"` and `provider`.
- **Run from your laptop with your own provider key** (`PRIME_API_KEY`,
  `SAIL_API_KEY`). roamux servers never hold a provider key.
  - Server-side provisioning (create from a phone, with roamux holding a
    provider key) is a deliberate follow-up. It is a product and billing
    decision.

## 2. What never crosses the roamux wire (§3.4)

| Secret | Path | Never in |
|---|---|---|
| **Model key** (`ANTHROPIC_API_KEY`, …) | You → your provider's secret store, **directly**. The sandbox sees a dummy value; the provider's egress proxy injects the real one into the model API's auth header. | roamux protocol, API, DB, logs, the CLI, the bootstrap script, the sandbox's env |
| **Provider API key** | Your shell → the provider's API | roamux servers, the sandbox |
| **Host credential** (hostId + secret) | Minted by the device flow; CLI → the provider's *secret* field (Prime `secrets`) or exec-time env (Sail); stored hashed server-side; kept at mode 0600 in `~/.roamux/cloud-hosts.json` for teardown | plain env fields, the bootstrap script, logs (scrubbed by `Redactor`) |
| **Ably key** | stays on the server | the sandbox. Cloud hosts run `ABLY_AUTH=host-token` and use the `roamux-cloud-linux-x64` build, which has **no baked key** |

With `ABLY_AUTH=host-token`, the daemon trades its host credential for a
1-hour Ably token scoped to `openremote:user:{owner}:host:{hostId}:*`
(`POST /api/host/ably-token`). A token leaked from a sandbox reaches one
host's channels for at most an hour, and a revoked host can't mint another.

> The laptop binary still bakes the root Ably key. That is a separate security
> issue: every host should move to host tokens. See the #139 PR.

Headless agent auth is covered in [`cloud-auth-spike.md`](cloud-auth-spike.md).

## 3. The `HostProvisioner` seam

`packages/provisioners`, held to the same discipline as `HarnessAdapter`:
typed, Zod-validated at each boundary, and one file per implementation.

```ts
interface HostProvisioner {
  id: "local" | "prime-intellect" | "sail"
  trustTier: "local" | "third-party-sandbox"
  isConfigured(): boolean                    // false ⇒ disabled
  create(spec, credential): Promise<ProvisionedHost>
  status(ref): Promise<ProvisionedHost | null>
  pause(ref) / resume(ref)
  teardown(ref)                              // idempotent; retryable errors flagged
  list({ userId })                           // leak detection
  lockEgress?(ref, allowlist)                // post-bootstrap lock-down
}
```

`provisionHost()` (`lifecycle.ts`) is the "one call". Its steps:
1. Mint a credential (device flow).
2. Record it locally.
3. `create`.
4. Tag the host (`/api/host/provisioned`).
5. Wait until it is online.
6. Lock egress.

On failure at **any** step, it tears down what was created, revokes the
credential, and rethrows a `ProvisionError` naming the step.

### Bootstrap (identical on every provider)

```
image → clone repo → install agent CLI + roamux daemon → headless auth → start daemon → dial out
```

`bootstrapScript(spec)` renders this as `/bin/sh`. It contains **no secret
values**, only env var *names*, and a test enforces that.

- A private repo can use `ROAMUX_GIT_TOKEN`, supplied as a provider secret and
  read through a git credential helper.
- `LocalProvisioner` runs the same steps natively: `git clone`, check the CLI,
  then spawn `roamux host` with a minimal env.

### Implementations

| | `local` | `prime-intellect` | `sail` |
|---|---|---|---|
| Enabled when | always | `PRIME_API_KEY` | `SAIL_API_KEY` (org-scoped) + `SAIL_APP_ID` |
| Machine | `roamux host` process | sandbox (`node:22-bookworm` by default) | Sailbox (OCI `node:22-bookworm`) |
| Start bootstrap | spawn | `start_command` | background `POST /exec` |
| Owner tag | state file `userId` | labels `roamux-user:<id>`, `roamux-host:<id>` | name `roamux-u-<user>-h-<host>`, `external_id` |
| Lifetime cap | n/a | `timeout_minutes` | `max_lifetime_seconds` |
| Pause / resume | SIGSTOP / SIGCONT | `/pause`, `/resume` (disk-only billing while paused) | `/pause`, `/resume` (compute billing stops) |
| Teardown | SIGTERM → SIGKILL, remove workdir | `DELETE /{id}` | `POST /{id}/terminate` |

## 4. Egress lock-down, per provider

**Run-phase allowlist** (`egressAllowlist(…, "run")`):
- the roamux API host
- `*.ably.net`, `*.ably.io`, `*.ably-realtime.com`
- the repo remote's host (`:22` for SSH)
- the model API host (`api.anthropic.com` / `api.openai.com`)

**Bootstrap phase** adds `registry.npmjs.org`, `github.com`,
`objects.githubusercontent.com` and `release-assets.githubusercontent.com`.
These are swapped out as soon as the daemon reports online.

| Provider | Bootstrap | Lock-down | Model-key injection |
|---|---|---|---|
| Prime Intellect | `network_allowlist` on create | `PUT /{id}/egress-policy` with `{allowlist, denylist: null, rules}`, keeping the existing `rules` because PUT replaces the whole policy | `network_rules: {"api.anthropic.com": {headers: {"x-api-key": "${prime.secrets.NAME}"}}}`. Global secret from `prime secret create NAME`; HTTPS on port 443 only; daemon trusts `/mnt/sandboxd/platform-ca.pem` via `NODE_EXTRA_CA_CERTS` |
| Sail | saved egress policy (`POST /egress-policies`) referenced by `egress_policy` | new saved run-phase policy, then `PUT /sailboxes/{id}/egress-policy` | the saved policy's `env` placeholder maps to the org secret (`PUT /secrets/NAME`), and `rules` inject the header. Sail forbids secrets in inline policies |
| local | none (your machine) | none | none (uses your own CLI login) |

## 5. Teardown always stops billing

- **Idempotent.** A not-found or already-terminated machine counts as
  success. `roamux cloud down` on a gone host prints "already gone".
- **Retried and verified.** `teardownWithRetry` retries 408/429/5xx and
  network errors with exponential backoff (5 attempts by default), then
  re-reads `status` and retries if the machine is still running. If it
  still fails, it raises an error that says billing may continue and to
  run `roamux cloud cleanup`.
- **Revoked.** After the machine is gone, the host credential is revoked,
  so even a missed machine can no longer get an Ably token. Its Ably
  access is gone within an hour.
- **Lifetime cap.** 24h by default (`--max-hours`), enforced by the
  provider as a backstop.
- **Leak detection.**
  - The CLI writes a record *before* the machine is created.
  - `roamux cloud ls` lists every machine the provider holds under your
    user label and flags any with no live record (`← LEAKED`).
  - `roamux cloud cleanup` tears those down.

## 6. Use it

```sh
# Free, no cloud account: a provisioned local host against your local stack
roamux cloud up --provider local --repo https://github.com/you/repo --harness mock
roamux cloud ls
roamux cloud down <hostId>

# Prime Intellect (your account; nothing else is configured server-side)
prime secret create ANTHROPIC_API_KEY          # your model key → Prime, directly
export PRIME_API_KEY=…                         # needs the `sandbox` scope
roamux cloud up --provider prime-intellect --repo https://github.com/you/repo \
  --harness claude-code --model-secret ANTHROPIC_API_KEY --max-hours 2
```

From source, use `bun apps/host/src/index.ts cloud …` and set
`OPENREMOTE_API_URL` (plus `TRANSPORT=ws RELAY_URL=…` for a local relay).

## 7. First real cloud run (not done yet)

This needs a real account and a real model key, so it is left to a human. Steps:

1. Publish `roamux-cloud-linux-x64` as a release asset:
   `bun run scripts/build-cli.ts` builds it with no Ably key baked in.
2. Run `prime secret create ANTHROPIC_API_KEY`, then `export PRIME_API_KEY=…`.
3. Run `roamux cloud up --provider prime-intellect --repo <public repo> --harness claude-code --model-secret ANTHROPIC_API_KEY --max-hours 1`.
4. Run one session from the web UI.
5. Run `roamux cloud down <hostId>`, then `roamux cloud ls` should show
   nothing and the Prime dashboard should show no sandbox.

Estimated cost:

| Provider | Size | Hourly | 30-minute test |
|---|---|---|---|
| Prime | 1 vCPU / 2 GiB / 10 GiB | ≈ $0.05 | ≈ $0.03 |
| Sail | 1 vCPU / 16 GiB minimum | ≤ $0.15 + $0.01 to create | ≈ $0.10 |

Model tokens are extra and depend on the prompt.

**Confirm during that run** (unverified from the docs alone):
- Does Claude Code accept a dummy `ANTHROPIC_API_KEY`, and does
  `claude auth status` (the adapter's `isInstalled`) count it as signed in?
- Prime: does `network_rules` header injection work with
  `NODE_EXTRA_CA_CERTS`?
- Prime: how are `labels` encoded as array query params on list?
- Sail: the saved-policy create path and the shape of its secret
  placeholder.
- Sail: does `GET /sailboxes/{id}` retrieve a box?
- Sail: is exec-request env kept out of the sailbox's listed env?
- Sail: where is its MITM CA?
