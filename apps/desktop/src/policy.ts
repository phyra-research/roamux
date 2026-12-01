/**
 * Pure navigation + CSP policy for the desktop shell. Kept free of Electron
 * imports so it is unit-testable under `bun test`.
 */

export type NavigationVerdict = "app" | "auth" | "external" | "block"

// GitHub pages the Supabase GitHub OAuth flow passes through (sign-in, 2FA,
// device verification, the authorize screen). Anything else on github.com is a
// normal link and opens in the system browser.
const GITHUB_AUTH_PATHS = ["/login", "/session", "/sessions"]

function parse(raw: string): URL | null {
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

/**
 * Decide what a top-level navigation may do:
 * - `app`: the roamux origin itself — stays in the window.
 * - `auth`: a hop of the same GitHub-via-Supabase OAuth flow the web client
 *   uses — stays in the window so the session cookie lands on the app origin.
 * - `external`: any other http(s)/mailto link — opened in the system browser.
 * - `block`: everything else (file:, javascript:, custom schemes…).
 */
export function classifyNavigation(raw: string, appOrigin: string): NavigationVerdict {
  const url = parse(raw)
  if (!url) return "block"
  if (url.origin === appOrigin) return "app"
  if (url.protocol === "https:") {
    if (url.hostname.endsWith(".supabase.co")) return "auth"
    const onAuthPath = GITHUB_AUTH_PATHS.some(
      (p) => url.pathname === p || url.pathname.startsWith(`${p}/`),
    )
    if (url.hostname === "github.com" && onAuthPath) return "auth"
  }
  if (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:") {
    return "external"
  }
  return "block"
}

/**
 * Content-Security-Policy injected on every app-origin response. Mirrors what
 * the web UI actually loads: same-origin Next assets + API, Ably (CDN script +
 * realtime endpoints), and Supabase. `'unsafe-inline'` scripts are required by
 * the Next app router's inline bootstrap; `'unsafe-eval'` and local websockets
 * only for a local dev server (React refresh / relay).
 */
export function buildCsp(opts: { dev: boolean }): string {
  const ably = ["ably.io", "ably-realtime.com", "ably.net"].flatMap((d) => [
    `https://*.${d}`,
    `wss://*.${d}`,
  ])
  const scriptSrc = ["'self'", "'unsafe-inline'", "https://cdn.ably.com"]
  const connectSrc = ["'self'", "https://*.supabase.co", "wss://*.supabase.co", ...ably]
  if (opts.dev) {
    scriptSrc.push("'unsafe-eval'")
    connectSrc.push(
      "ws://localhost:*",
      "ws://127.0.0.1:*",
      "http://localhost:*",
      "http://127.0.0.1:*",
    )
  }
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": scriptSrc,
    "connect-src": connectSrc,
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:"],
    "font-src": ["'self'", "data:"],
    "worker-src": ["'self'"],
    "manifest-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "frame-src": ["'none'"],
    "frame-ancestors": ["'none'"],
    "form-action": ["'self'", "https://*.supabase.co", "https://github.com"],
  }
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ")
}
