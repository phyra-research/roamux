# roamux desktop

A native desktop window for the **same** roamux UI you get on the web and as a
phone PWA. It's a thin, hardened [Electron](https://www.electronjs.org/) shell
(pinned to **45.5.0**) that loads the roamux web origin. There's no UI fork and
no bundled server.

- **Prod:** loads `https://remote.phyra.ai`. Sign-in (GitHub via Supabase) and
  the host connection (Ably) work exactly as they do in a browser.
- **Dev:** loads `ROAMUX_DESKTOP_URL` (default for `dev`: `http://localhost:3000`).

## Run it (dev)

```sh
bun install                 # also fetches the Electron binary (postinstall)
bun run dev                 # relay + mock host + web at :3000 (see CONTRIBUTING)
bun run dev:desktop         # opens the desktop window on http://localhost:3000
```

For a signed-in UI with no GitHub login, use CONTRIBUTING's Level C setup
(`apps/web/.env.local` with the dev-auth bypass). Then pair the mock host from
the window as you would in a browser. To point at another server, set
`ROAMUX_DESKTOP_URL` (it must be `https://…`, or `http://` on localhost only).

## Build it (macOS)

```sh
bun run build:desktop
# → apps/desktop/out/roamux-darwin-<arch>/roamux.app  (+ .zip next to it)
```

The build is **unsigned**, so macOS Gatekeeper warns on first open:
right-click → Open, or run `xattr -dr com.apple.quarantine roamux.app`.
To run the packaged app against a local stack:
`ROAMUX_DESKTOP_URL=http://localhost:3000 out/roamux-darwin-arm64/roamux.app/Contents/MacOS/roamux`.
`out/` is gitignored. Never commit it.

## Security model

| Concern | How it's handled |
|---|---|
| Node/OS access from the page | `sandbox`, `contextIsolation`, `nodeIntegration: false`, no preload, no IPC, `<webview>` disabled. The page can't reach anything a browser tab couldn't. |
| CSP | A strict policy is injected on every app-origin response (`src/policy.ts`: self + Ably CDN/realtime + Supabase). `'unsafe-eval'` and local websockets apply only to a localhost dev server. |
| Navigation | Only the app origin and the GitHub/Supabase OAuth hops stay in the window. Other http(s)/mailto links open in the system browser. Popups are denied, and `file:`/custom schemes are blocked. |
| Permissions | Only `notifications`, and only for the app origin. Everything else is denied. |
| Secrets | None are bundled. The app only knows a public URL, and server secrets stay on Vercel. Session cookies are encrypted at rest (`EnableCookieEncryption` fuse). |
| Binary abuse | Fuses turn off `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, and `--inspect`, and the app loads only from its asar. |

## Desktop-only code

The only desktop-specific code lives in this package. The web app has no
desktop branch. The shell adds ` roamux-desktop/<version>` to the user agent,
so a future desktop-only tweak can check for that.

## Follow-ups (not in #142)

- Code signing + notarization (macOS), Authenticode (Windows)
- Auto-update
- CI builds / release artifacts
- Windows and Linux packaging (the shell is cross-platform, but packaging is untested; `package:mac` is macOS-only)
- Sign-in through the system browser (loopback/deep link) instead of in-window OAuth
- Tray icon / dock badge for pending approvals
