import { hostChannelScope, hostClientId } from "@openremote/protocol"
import { ablyConfigured, createScopedTokenRequest } from "../../../../lib/api/ably"
import { HostCredentialBody, authenticateHost } from "../../../../lib/api/host-auth"
import { fail, ok, parseBody, unauthorized } from "../../../../lib/api/respond"

/**
 * POST /api/host/ably-token: trade a host credential for a short-lived Ably
 * TokenRequest scoped to `openremote:user:{owner}:host:{hostId}:*` only (#139).
 * Hosts on third-party sandboxes use this (ABLY_AUTH=host-token) so they never
 * hold an Ably API key; a leaked token reaches one host's channels for at
 * most an hour, and a revoked host can't mint a new one.
 *
 * AUTH SURFACE: new host-authenticated route. Flagged for review in the PR.
 */
export async function POST(req: Request) {
  const body = await parseBody(req, HostCredentialBody)
  if (!body.ok) return body.response
  if (!ablyConfigured()) return fail(503, "realtime not configured")

  const host = await authenticateHost(body.value.hostId, body.value.hostSecret)
  if (!host) return unauthorized("invalid host credential")

  const tokenRequest = await createScopedTokenRequest(hostClientId(host.hostId), {
    [hostChannelScope(host.hostId, host.userId)]: ["subscribe", "publish", "presence"],
  })
  // Ably's auth callback expects the raw TokenRequest, not our {ok,data} envelope.
  return Response.json(tokenRequest)
}
