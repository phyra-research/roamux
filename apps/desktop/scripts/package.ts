#!/usr/bin/env bun
/**
 * Package the desktop app for the current macOS arch → `out/roamux-darwin-<arch>/roamux.app`
 * (+ a zip next to it). Unsigned — code signing/notarization is a follow-up.
 *
 * Only the bundled main process (`dist/main.cjs`, built by `bun run build`) is
 * shipped: it is staged into a minimal app dir so no workspace sources,
 * node_modules, or env files can end up inside the asar.
 */
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { FuseV1Options, FuseVersion, flipFuses } from "@electron/fuses"
import { packager } from "@electron/packager"

if (process.platform !== "darwin") {
  console.error("package:mac only runs on macOS (Windows/Linux packaging is a follow-up).")
  process.exit(1)
}

const root = resolve(import.meta.dir, "..")
const out = join(root, "out")
const stage = join(out, "stage")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }
const require = createRequire(import.meta.url)
const electronVersion = (require("electron/package.json") as { version: string }).version

function run(cmd: string, args: string[]): void {
  const result = spawnSync(cmd, args, { stdio: "inherit" })
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`)
}

/** Build an .icns from the web app's PWA icon using macOS's sips + iconutil. */
function buildIcon(): string {
  const src = resolve(root, "../web/public/icons/icon-512.png")
  const iconset = join(out, "roamux.iconset")
  mkdirSync(iconset, { recursive: true })
  for (const size of [16, 32, 128, 256, 512]) {
    const one = join(iconset, `icon_${size}x${size}.png`)
    const two = join(iconset, `icon_${size}x${size}@2x.png`)
    run("sips", ["-z", `${size}`, `${size}`, src, "--out", one])
    if (size * 2 <= 512) run("sips", ["-z", `${size * 2}`, `${size * 2}`, src, "--out", two])
  }
  const icns = join(out, "roamux.icns")
  run("iconutil", ["-c", "icns", iconset, "-o", icns])
  return icns
}

const mainJs = join(root, "dist/main.cjs")
if (!existsSync(mainJs)) throw new Error("dist/main.cjs missing — run `bun run build` first")

rmSync(out, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })
copyFileSync(mainJs, join(stage, "main.cjs"))
writeFileSync(
  join(stage, "package.json"),
  JSON.stringify({ name: "roamux", productName: "roamux", version: pkg.version, main: "main.cjs" }),
)

const [appDir] = await packager({
  dir: stage,
  out,
  name: "roamux",
  platform: "darwin",
  arch: process.arch === "arm64" ? "arm64" : "x64",
  electronVersion,
  appVersion: pkg.version,
  appBundleId: "ai.phyra.roamux",
  appCategoryType: "public.app-category.developer-tools",
  icon: buildIcon(),
  asar: true,
  prune: false,
  overwrite: true,
})
if (!appDir) throw new Error("packager produced no output")
const appPath = join(appDir, "roamux.app")

// Turn off Electron features a shell that only loads a web page never needs,
// so the binary can't be abused as a generic Node runtime.
await flipFuses(appPath, {
  version: FuseVersion.V1,
  resetAdHocDarwinSignature: true,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
})

const zip = `${appDir}.zip`
run("ditto", ["-c", "-k", "--keepParent", appPath, zip])
rmSync(stage, { recursive: true, force: true })
console.log(`\n✓ ${appPath}\n✓ ${zip}  (Electron ${electronVersion}, unsigned)`)
