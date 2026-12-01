import { getHostOwnerByCredential } from "@openremote/db"
import { z } from "zod"
import { hashSecret } from "./codes"

/** Every host-authenticated body carries the host credential. */
export const HostCredentialBody = z.object({
  hostId: z.string().uuid(),
  hostSecret: z.string().min(16).max(512),
})

/**
 * Resolve a host credential to `{hostId, userId}`, or null if it is unknown or
 * revoked. The user scope ALWAYS comes from the credential, never from the
 * request, so a host can only act on itself, under its own owner (§3.3).
 */
export async function authenticateHost(
  hostId: string,
  hostSecret: string,
): Promise<{ hostId: string; userId: string } | null> {
  const userId = await getHostOwnerByCredential(hostId, hashSecret(hostSecret))
  return userId ? { hostId, userId } : null
}
