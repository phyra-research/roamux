import { describe, expect, test } from "bun:test"
import { hostTokenAuthCallback } from "./host-token.js"

const account = { apiUrl: "https://api.test/", hostId: "h1", hostSecret: "s3cret-s3cret-s3cret" }

function call(fetchImpl: typeof fetch): Promise<{ err: unknown; token: unknown }> {
  return new Promise((resolve) => {
    // why: Ably's TokenParams shape is irrelevant to our callback.
    hostTokenAuthCallback(account, fetchImpl)({} as never, (err, token) => resolve({ err, token }))
  })
}

describe("hostTokenAuthCallback", () => {
  test("posts the host credential and returns the token request", async () => {
    let seen: { url: string; body: unknown } | undefined
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(String(init.body)) }
      return Response.json({ keyName: "k", mac: "m" })
    }) as unknown as typeof fetch
    const { err, token } = await call(fake)
    expect(err).toBeNull()
    expect(token).toEqual({ keyName: "k", mac: "m" })
    expect(seen?.url).toBe("https://api.test/api/host/ably-token")
    expect(seen?.body).toEqual({ hostId: "h1", hostSecret: account.hostSecret })
  })

  test("a revoked host gets an error that does not echo the secret", async () => {
    const fake = (async () =>
      new Response(`bad ${account.hostSecret}`, { status: 401 })) as unknown as typeof fetch
    const { err, token } = await call(fake)
    expect(token).toBeNull()
    expect(String(err)).toContain("401")
    expect(String(err)).not.toContain(account.hostSecret)
  })
})
