# Spike: headless agent auth in a cloud sandbox (#139)

> **Question.** A cloud host is a sandbox with no browser and no human at its
> keyboard. How does the agent CLI inside it (Claude Code, Codex, OpenCode)
> authenticate, and what does each option mean for where the model credential
> ends up?
>
> **Answer.** The sandbox gets a dummy key. The provider's egress proxy swaps in
> the real key on outbound HTTPS to the model API, so the real key never enters
> the sandbox. Both Prime Intellect and Sail support this. If that's not
> possible, use the provider's secret store, injected as an env var. In every
> case the key goes from the user straight to the provider and never through
> roamux.

Sources: the official docs, read on 2026-12-01:
- code.claude.com/docs/en/iam and /settings
- learn.chatgpt.com/docs/auth (the Codex auth page)
- opencode.ai/docs/providers and /cli
- docs.primeintellect.ai/sandboxes/{secrets,network-isolation}
- docs.sailresearch.com/sailboxes plus its API reference

We tried no real keys or accounts. Anything marked **unverified** was not in the
pages we read.

## 1. The options, per agent CLI

### Claude Code

Credentials, in the order Claude Code prefers them (from the IAM page):

| Option | How | Exposure | Headless? |
|---|---|---|---|
| `ANTHROPIC_API_KEY` env | `X-Api-Key` header; always wins in `-p` mode | Console API key, per org/workspace, revocable in Console | ✅ |
| `ANTHROPIC_AUTH_TOKEN` env | `Authorization: Bearer`, for LLM gateways | whatever the gateway issues | ✅ |
| `apiKeyHelper` setting | a script prints the key on demand | the key is fetched just in time, not stored | ✅ |
| `CLAUDE_CODE_OAUTH_TOKEN` env | from `claude setup-token` | **1-year** subscription token (Pro/Max/Team/Ent) covering the user's whole plan | ✅ but discouraged |
| `~/.claude/.credentials.json` | written by `/login` (0600; Keychain on macOS) | refreshable subscription login | ❌ copying it is unsupported/unverified |
| Bedrock / Vertex / Foundry | `CLAUDE_CODE_USE_BEDROCK` etc. plus cloud credentials | the cloud account's IAM | ✅ |

Notes:
- There is **no device-code flow**. `/login` and `setup-token` need a browser
  somewhere, though not inside the sandbox.
- `--bare` ignores `CLAUDE_CODE_OAUTH_TOKEN`.
- Managed settings (`forceLoginMethod`, `allowedProviders`) can block env keys in
  enterprise orgs.
- `ANTHROPIC_BASE_URL` points Claude Code at a gateway, which is another way to
  keep the real key outside the sandbox.
- roamux's adapter today checks `claude auth status` for `"loggedIn": true`
  (`claude-code-adapter.ts`). With an env key, the bootstrap check is
  `claude -p --max-turns 1 "ok"`, or a skip with a warning (see §4).

### Codex CLI

| Option | How | Exposure | Headless? |
|---|---|---|---|
| `OPENAI_API_KEY` | `printenv OPENAI_API_KEY \| codex login --with-api-key` | an OpenAI API key; billed at API rates; revocable | ✅ (docs: "recommended default for automation") |
| `CODEX_ACCESS_TOKEN` | `codex login --with-access-token` | an enterprise-admin-issued token for "trusted scripts/CI" | ✅ (enterprise only) |
| Device auth | `codex login --device-auth` (beta) | ChatGPT-plan tokens, refreshed automatically | ⚠️ needs a human to approve the code once per sandbox |
| Copy `~/.codex/auth.json` | `docker cp` / `scp` | the user's ChatGPT-plan session; "treat it like a password" | ✅ but discouraged |

Notes:
- `cli_auth_credentials_store` (`file|keyring|auto|ephemeral`) controls where the
  credential is stored. In a sandbox, use `ephemeral` or `file`.
- `CODEX_API_KEY` appears in community posts but is **unverified** in the
  official docs.
- Token lifetimes and how to revoke ChatGPT sign-ins are **unverified**.

### OpenCode

| Option | How | Exposure | Headless? |
|---|---|---|---|
| Provider env vars | e.g. `OPENROUTER_API_KEY`, AWS/GCP/Azure credential env, and for custom providers an `env: ["ACME_API_KEY"]` array in `opencode.jsonc` | whatever key that provider issues | ✅ |
| Config substitution | `"apiKey": "{env:VAR}"` in config | same as above; the key stays out of the config file | ✅ |
| `/connect` login (OAuth/device for ChatGPT and Copilot) | interactive in the TUI | a plan session | ❌ |

Notes:
- **Unverified** in the pages we read: the `opencode auth login` subcommand,
  `~/.local/share/opencode/auth.json`, and whether the Anthropic provider reads
  `ANTHROPIC_API_KEY` from env. roamux's preflight runs `opencode auth list`
  today, which suggests the subcommand exists, so confirm it in a real run.
- Env vars must be visible to the OpenCode **server** process, which the roamux
  daemon spawns, so it inherits the daemon's env.

## 2. Where the key can live, from best to worst

1. **Egress header injection (recommended).**
   - The user stores the key once in the provider's own secret store (Prime:
     `prime secret create`; Sail: `PUT /secrets/{name}`).
   - The sandbox's egress policy has a rule for the model host
     (`api.anthropic.com`, `api.openai.com`, …) that injects the header with
     the real value.
   - The CLI inside runs with a **dummy** value such as
     `ANTHROPIC_API_KEY=roamux-egress-injected`.
   - Result: neither the agent, a prompt-injected tool call, a stray `env`
     dump, nor a sandbox compromise can read the key.
   - Cost: the CLI must trust the provider's MITM CA. Set
     `NODE_EXTRA_CA_CERTS=/mnt/sandboxd/platform-ca.pem` on Prime. Sail's CA
     path is **unverified**.
   - Rules apply to HTTPS on port 443 only.
2. **Provider secret store as env.**
   - Prime's `secrets` field (encrypted, never returned, injected as env vars),
     or an env var set from a Sail org secret.
   - The key is inside the sandbox, so the agent can read it, but it never
     passes through roamux.
   - Use this when header injection isn't possible, for example a CLI that
     won't accept a custom CA.
3. **Subscription tokens** (`CLAUDE_CODE_OAUTH_TOKEN`, a copied
   `~/.codex/auth.json`).
   - They work, but they are long-lived (one year for Claude) and cover the
     user's whole consumer plan.
   - They are effectively "my account" handed to a third party, and their use
     on shared or third-party infrastructure may conflict with the plan's
     terms.
   - Documented, **not** offered by default. roamux will not plumb them.

**Never acceptable:** the key in the roamux protocol, in the roamux DB, in API
request logs, in the bootstrap script text, or in a provider's plain
`environment_vars` / `env` field (both providers say those are visible on
inspect).

## 3. The roamux host credential is a separate secret

The sandbox also needs a **roamux host credential** (hostId plus host secret)
to dial out. This is roamux's own secret, not the model key.

- **Issued by** the existing device flow, run by `roamux cloud up` on the
  user's laptop.
- **Delivered** as a provider *secret* (Prime `secrets`; Sail exec-time env).
  It is never put in a plain env field or in the script.
- **Scope:** it can only fetch an Ably token for
  `openremote:user:{userId}:host:{hostId}:*` (`/api/host/ably-token`) and post
  heartbeats. It is stored hashed server-side and revoked at teardown.

Important: the packaged `roamux` binary today bakes in the **root Ably key**,
which can reach every user's channels. A cloud host must therefore run with
`ABLY_AUTH=host-token` and never with a baked key. Tracked as a separate
security issue; see the #139 PR.

## 4. What the provisioner does per harness (`HeadlessAuth` recipes)

| harness | dummy env | real key injected for | CA env | verify command |
|---|---|---|---|---|
| `claude-code` | `ANTHROPIC_API_KEY` | `api.anthropic.com` (`x-api-key`) | `NODE_EXTRA_CA_CERTS` | `claude --version` (auth is proven by the first run) |
| `codex` | `OPENAI_API_KEY` | `api.openai.com` (`authorization: Bearer`) | `NODE_EXTRA_CA_CERTS` / `CODEX_CA_CERTIFICATE` | `codex --version` |
| `opencode` | provider env (default `ANTHROPIC_API_KEY`) | that provider's host | `NODE_EXTRA_CA_CERTS` | `opencode --version` |
| `mock` | none | none | none | none |

Why the verify step only checks the binary: with header injection, the CLI's
own "am I logged in" check (`claude auth status`, `codex login status`) can't
tell a dummy key from a real one. The real proof is the first model call, which
the daemon surfaces as `agent.failed` if the key is wrong. This is a known gap
to confirm in the first real-cloud run.

## 5. Open questions for the real run

- Does Claude Code accept a dummy `ANTHROPIC_API_KEY` without a local
  preflight call?
- Does Sail inject secrets on its MITM path with a CA we need to trust, and
  where is that CA?
- Does Codex `--with-api-key` store the dummy and then work through injection?
- Are OpenCode's provider env names stable?
