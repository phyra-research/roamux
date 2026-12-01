import type { AblyTransportOptions } from "@openremote/protocol"
import type { EnvAccount } from "./config.js"

type AuthCallback = NonNullable<AblyTransportOptions["authCallback"]>
type TokenResult = Parameters<Parameters<AuthCallback>[1]>[1]

/**
 * Ably `authCallback` for ABLY_AUTH=host-token: trade the host credential for
 * a short-lived TokenRequest scoped to this host's own channels
 * (`POST /api/host/ably-token`). The host never holds an Ably API key, which
 * matters on a third-party cloud sandbox (#139). Ably calls this again on
 * expiry, so a revoked host stops being able to reconnect.
 */
export function hostTokenAuthCallback(
  account: Pick<EnvAccount, "apiUrl" | "hostId" | "hostSecret">,
  fetchImpl: typeof fetch = fetch,
): AuthCallback {
  const url = `${account.apiUrl.replace(/\/$/, "")}/api/host/ably-token`
  return (_params, callback) => {
    fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostId: account.hostId, hostSecret: account.hostSecret }),
      signal: AbortSignal.timeout(10_000),
    })
      .then(async (res) => {
        // Never echo the response/request body. Status only, so no secret
        // can reach a log line.
        if (!res.ok) throw new Error(`host token request failed (HTTP ${res.status})`)
        // why: the body is a TokenRequest minted by our own API; Ably validates it.
        callback(null, (await res.json()) as TokenResult)
      })
      .catch((err: Error) => callback(err.message, null))
  }
}
