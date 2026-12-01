/**
 * roamux desktop — a thin, hardened Electron shell around the roamux web UI.
 *
 * It loads the SAME web origin the browser/PWA uses (prod: remote.phyra.ai;
 * dev: ROAMUX_DESKTOP_URL=http://localhost:3000), so auth (Supabase GitHub
 * OAuth) and host connectivity (Ably / local relay) are byte-for-byte the web
 * client's. The page gets no Node/OS access: no preload, no IPC, sandboxed,
 * context-isolated, with a strict CSP injected on every app-origin response.
 */
import { BrowserWindow, Menu, app, session, shell } from "electron"
import { isLocalDev, resolveAppUrl } from "./config"
import { buildCsp, classifyNavigation } from "./policy"

const appUrl = resolveAppUrl(process.env)
const appOrigin = appUrl.origin
const csp = buildCsp({ dev: isLocalDev(appUrl) })

// Every renderer is sandboxed, even ones we don't create directly.
app.enableSandbox()

if (!app.requestSingleInstanceLock()) app.quit()

let mainWindow: BrowserWindow | null = null

function openExternally(url: string): void {
  if (classifyNavigation(url, appOrigin) === "block") return
  void shell.openExternal(url)
}

function hardenSession(): void {
  const ses = session.defaultSession

  // Inject the CSP on app-origin responses only (third-party OAuth pages keep
  // their own policies). Strip any server-sent CSP so ours is authoritative.
  ses.webRequest.onHeadersReceived({ urls: [`${appOrigin}/*`] }, (details, callback) => {
    const headers = { ...details.responseHeaders }
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === "content-security-policy") delete headers[name]
    }
    headers["Content-Security-Policy"] = [csp]
    callback({ responseHeaders: headers })
  })

  // Only browser notifications (the web app's background alerts, #113), and
  // only for the app origin. Camera/mic/geolocation/etc. are always denied.
  const allowed = (permission: string, origin: string) =>
    permission === "notifications" && origin === appOrigin
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const origin = details.requestingUrl ? new URL(details.requestingUrl).origin : ""
    callback(allowed(permission, origin))
  })
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
    allowed(permission, requestingOrigin),
  )
}

app.on("web-contents-created", (_event, contents) => {
  // No <webview> embedding, no popups: new windows open in the system browser.
  contents.on("will-attach-webview", (event) => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    openExternally(url)
    return { action: "deny" }
  })

  // Top-level navigations stay in-window only for the app and its OAuth hops.
  const guard = (event: Electron.Event, url: string) => {
    const verdict = classifyNavigation(url, appOrigin)
    if (verdict === "app" || verdict === "auth") return
    event.preventDefault()
    if (verdict === "external") openExternally(url)
  }
  contents.on("will-navigate", (event) => guard(event, event.url))
  contents.on("will-redirect", (event) => guard(event, event.url))
})

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 380,
    minHeight: 560,
    title: "roamux",
    backgroundColor: "#FAF1CA",
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: true,
    },
  })
  mainWindow.once("ready-to-show", () => mainWindow?.show())
  mainWindow.on("closed", () => {
    mainWindow = null
  })

  // A dev server that isn't up yet (or a dropped network) shouldn't leave a
  // dead white window — retry the main frame until it loads.
  mainWindow.webContents.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return // -3: aborted (e.g. our own redirect guard)
    console.error(`[desktop] failed to load ${url}: ${desc} (${code}); retrying`)
    setTimeout(() => void mainWindow?.loadURL(appUrl.toString()), 2000)
  })

  void mainWindow.loadURL(appUrl.toString())
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// Identifies the shell (e.g. for server logs) without changing web behavior.
app.userAgentFallback = `${app.userAgentFallback} roamux-desktop/${app.getVersion()}`

app.on("second-instance", () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
})

app.whenReady().then(() => {
  hardenSession()
  buildMenu()
  createWindow()
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit()
})
