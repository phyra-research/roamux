import { z } from "zod"

/**
 * Where the desktop shell points. The desktop app is a thin client of the SAME
 * web origin the browser/PWA uses — it never bundles the Next server, so no
 * server secrets (service-role key, DB URL, Ably key) ever ship in the app.
 */
export const PROD_APP_URL = "https://remote.phyra.ai"

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

// why: plain http is only acceptable for a local dev server; anything remote
// must be https so the session cookie and OAuth redirect can't be sniffed.
const AppUrl = z
  .string()
  .url()
  .transform((raw) => new URL(raw))
  .refine(
    (url) =>
      url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)),
    { message: "must be https (or http on localhost)" },
  )

/** Resolve the app URL from `ROAMUX_DESKTOP_URL`, defaulting to production. */
export function resolveAppUrl(env: Record<string, string | undefined>): URL {
  const raw = env.ROAMUX_DESKTOP_URL?.trim() || PROD_APP_URL
  const parsed = AppUrl.safeParse(raw)
  if (!parsed.success) {
    throw new Error(`ROAMUX_DESKTOP_URL is invalid (${raw}): ${parsed.error.issues[0]?.message}`)
  }
  return parsed.data
}

/** A local dev server (http on localhost) — enables dev-only CSP relaxations. */
export function isLocalDev(url: URL): boolean {
  return url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)
}
