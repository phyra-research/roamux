import { getHostForUser, revokeHost, setHostProvisioned } from "@openremote/db"
import { z } from "zod"
import { HostCredentialBody, authenticateHost } from "../../../../lib/api/host-auth"
import { notFound, ok, parseBody, unauthorized } from "../../../../lib/api/respond"

/**
 * Host-credential-authenticated lifecycle hooks for provisioned (cloud) hosts
 * (#139). The `roamux cloud` CLI holds the host credential it minted with the
 * device flow and uses it to:
 *   POST {op:"record"}: tag the host with provider/ref/trust tier (metadata only)
 *   POST {op:"status"}: poll until the daemon has dialed out
 *   DELETE: revoke the host at teardown
 * Scope comes from the credential, so a caller can only touch that one host.
 *
 * AUTH SURFACE: new host-authenticated route. Flagged for review in the PR.
 */
const PostBody = z.discriminatedUnion("op", [
  HostCredentialBody.extend({
    op: z.literal("record"),
    provider: z.enum(["local", "prime-intellect", "sail"]),
    ref: z
      .string()
      .regex(/^[\w.:-]{1,200}$/)
      .min(1),
    trustTier: z.enum(["local", "third-party-sandbox"]),
  }),
  HostCredentialBody.extend({ op: z.literal("status") }),
])

export async function POST(req: Request) {
  const body = await parseBody(req, PostBody)
  if (!body.ok) return body.response
  const host = await authenticateHost(body.value.hostId, body.value.hostSecret)
  if (!host) return unauthorized("invalid host credential")

  if (body.value.op === "record") {
    const { provider, ref, trustTier } = body.value
    const meta = { provider, ref, trustTier, createdAt: new Date().toISOString() }
    if (!(await setHostProvisioned(host.hostId, host.userId, meta))) return notFound()
  }
  const row = await getHostForUser(host.hostId, host.userId)
  if (!row) return notFound()
  return ok({ status: row.status, lastSeenAt: row.lastSeenAt })
}

export async function DELETE(req: Request) {
  const body = await parseBody(req, HostCredentialBody)
  if (!body.ok) return body.response
  const host = await authenticateHost(body.value.hostId, body.value.hostSecret)
  // Idempotent: an already-revoked credential means the work is done.
  if (!host) return ok({ revoked: true })
  await revokeHost(host.hostId, host.userId)
  return ok({ revoked: true })
}
