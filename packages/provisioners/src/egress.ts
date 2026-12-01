import { headlessAuthFor } from "./headless-auth.js"
import type { Harness } from "./types.js"

/**
 * Egress allowlists for a provisioned host (#139: "lock sandbox egress to
 * dial-out + the repo remote"). Two phases:
 *   - `bootstrap`: also allows the package/release hosts needed to install the
 *     agent CLI and the roamux daemon;
 *   - `run`: dial-out only (roamux API + Ably), plus the repo remote (for
 *     fetch/push) and the model API host (where the provider injects the key).
 * Once the host is online, the lifecycle swaps `bootstrap` for `run`.
 * Entries are domain names, `*.domain` wildcards or `host:port`, the common
 * subset both Prime Intellect and Sail accept.
 */

/** Ably realtime + fallback hosts (the daemon's transport in production). */
export const ABLY_HOSTS = ["*.ably.net", "*.ably.io", "*.ably-realtime.com"] as const

/** Needed only while bootstrap installs the agent CLI and the roamux binary. */
export const BOOTSTRAP_HOSTS = [
  "registry.npmjs.org",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
] as const

/** Hostname (and `:22` for SSH remotes) of a git remote URL. */
export function repoHost(url: string): string {
  const scp = /^git@([\w.-]+):/.exec(url)
  if (scp) return `${scp[1]}:22`
  const parsed = new URL(url)
  if (parsed.protocol === "ssh:") return `${parsed.hostname}:${parsed.port || "22"}`
  return parsed.hostname
}

export type EgressInput = {
  apiUrl: string
  repoUrl: string
  harness: Harness
  modelApiHost?: string
  phase: "bootstrap" | "run"
}

export function egressAllowlist(input: EgressInput): string[] {
  const auth = headlessAuthFor(input.harness)
  const hosts = [
    new URL(input.apiUrl).hostname,
    ...ABLY_HOSTS,
    ...(input.repoUrl.startsWith("file://") ? [] : [repoHost(input.repoUrl)]),
    ...(auth ? [input.modelApiHost ?? auth.modelHost] : []),
    ...(input.phase === "bootstrap" ? BOOTSTRAP_HOSTS : []),
  ]
  return [...new Set(hosts)]
}
