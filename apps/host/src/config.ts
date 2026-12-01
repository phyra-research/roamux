import { hostname } from "node:os"
import { resolve } from "node:path"

export type AdapterKind = "mock" | "opencode" | "claude-code" | "codex"
export type TransportKind = "ws" | "ably"
/** `key` = Ably API key (dev/self-host, laptops today); `host-token` = scoped token from the API. */
export type AblyAuthKind = "key" | "host-token"

/**
 * A host credential given via env instead of `roamux login`. Provisioned cloud
 * hosts (#139) get it from the provider's secret store and can't run the
 * interactive device flow.
 */
export type EnvAccount = { apiUrl: string; hostId: string; hostSecret: string; userId: string }

export type HostConfig = {
  relayUrl: string
  hostName: string
  adapter: AdapterKind
  opencodeUrl: string | undefined
  defaultProjectPath: string
  dbPath: string
  /** Base web URL used to render the pairing link. */
  webUrl: string
  /** Which transport the host uses to reach clients: local relay WS, or Ably. */
  transport: TransportKind
  /** Ably API key (dev/self-host). Required when transport === "ably". */
  ablyApiKey: string | undefined
  /** Max concurrently live agent sessions on this host (HOST_MAX_SESSIONS, #137). */
  maxSessions: number
  /** How the host authenticates to Ably (ABLY_AUTH). */
  ablyAuth: AblyAuthKind
  /** Non-interactive account from ROAMUX_HOST_ID/SECRET/USER_ID/API_URL, if set. */
  envAccount: EnvAccount | undefined
  /** Fixed pairing token (HOST_PAIRING_TOKEN) for the local relay path, if set. */
  pairingToken: string | undefined
}

import { homedir } from "node:os"
import { join } from "node:path"
import { BAKED_ABLY_KEY, BAKED_API_URL } from "./baked-config.js"
import { DEFAULT_MAX_SESSIONS } from "./host-session-manager.js"

function env(name: string): string | undefined {
  const v = process.env[name]
  return v === undefined || v === "" ? undefined : v
}

/** Whether the process is a distributed binary (has baked config). */
export const IS_PACKAGED = BAKED_API_URL !== undefined

export function loadConfig(): HostConfig {
  const adapter = (env("AGENT_ADAPTER") ?? (IS_PACKAGED ? "opencode" : "mock")) as AdapterKind
  const valid: AdapterKind[] = ["mock", "opencode", "claude-code", "codex"]
  if (!valid.includes(adapter)) {
    throw new Error(
      `AGENT_ADAPTER must be one of ${valid.map((v) => `"${v}"`).join(", ")}, got "${adapter}"`,
    )
  }
  // Packaged binaries default to Ably (they reach a hosted account); running from
  // source defaults to the local relay WS.
  const transport = (env("TRANSPORT") ?? (IS_PACKAGED ? "ably" : "ws")) as TransportKind
  if (transport !== "ws" && transport !== "ably") {
    throw new Error(`TRANSPORT must be "ws" or "ably", got "${transport}"`)
  }
  const ablyAuth = (env("ABLY_AUTH") ?? "key") as AblyAuthKind
  if (ablyAuth !== "key" && ablyAuth !== "host-token") {
    throw new Error(`ABLY_AUTH must be "key" or "host-token", got "${ablyAuth}"`)
  }
  const envAccount = loadEnvAccount()
  // host-token: never touch an Ably API key (not even a baked one). The host
  // only ever holds a token scoped to its own user+host channels (#139).
  const ablyApiKey = ablyAuth === "host-token" ? undefined : (env("ABLY_API_KEY") ?? BAKED_ABLY_KEY)
  if (transport === "ably" && ablyAuth === "key" && !ablyApiKey) {
    throw new Error("TRANSPORT=ably requires ABLY_API_KEY (or a packaged build)")
  }
  const maxSessions = Number(env("HOST_MAX_SESSIONS") ?? DEFAULT_MAX_SESSIONS)
  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw new Error(
      `HOST_MAX_SESSIONS must be a positive integer, got "${env("HOST_MAX_SESSIONS")}"`,
    )
  }
  // Packaged binaries store state under ~/.roamux so they work from any cwd.
  const defaultDb = IS_PACKAGED ? join(homedir(), ".roamux", "host.sqlite") : ".roamux/host.sqlite"
  return {
    relayUrl: env("RELAY_URL") ?? "ws://127.0.0.1:8787",
    hostName: env("HOST_NAME") ?? hostname(),
    adapter,
    opencodeUrl: env("OPENCODE_URL"),
    // The project directory OpenCode operates on. Resolved to absolute so the
    // spawn cwd and the directory-scoped session listing always agree.
    defaultProjectPath: resolve(env("DEFAULT_PROJECT_PATH") ?? process.cwd()),
    dbPath: env("HOST_DB_PATH") ?? defaultDb,
    webUrl: env("WEB_URL") ?? BAKED_API_URL ?? "http://localhost:3000",
    transport,
    ablyApiKey,
    maxSessions,
    ablyAuth,
    envAccount,
    pairingToken: env("HOST_PAIRING_TOKEN"),
  }
}

const ACCOUNT_VARS = ["ROAMUX_HOST_ID", "ROAMUX_HOST_SECRET", "ROAMUX_USER_ID", "ROAMUX_API_URL"]

/** All four ROAMUX_* account vars, or none. A partial set is a config error. */
function loadEnvAccount(): EnvAccount | undefined {
  const [hostId, hostSecret, userId, apiUrl] = ACCOUNT_VARS.map(env)
  if (!hostId && !hostSecret && !userId && !apiUrl) return undefined
  if (!hostId || !hostSecret || !userId || !apiUrl) {
    const missing = ACCOUNT_VARS.filter((n) => !env(n)).join(", ")
    throw new Error(`incomplete host account in env, missing: ${missing}`)
  }
  return { hostId, hostSecret, userId, apiUrl }
}
