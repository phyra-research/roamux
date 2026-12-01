#!/usr/bin/env bun
/**
 * Make sure Electron's platform binary is downloaded. Bun's isolated installs
 * can skip the `electron` package's own postinstall (lifecycle scripts are
 * blocked by default), which leaves `electron .` with no binary. This runs the
 * package's own `install.js` when its `path.txt` marker is missing.
 */
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

const require = createRequire(import.meta.url)
const electronDir = dirname(require.resolve("electron/package.json"))

if (!existsSync(join(electronDir, "path.txt"))) {
  process.stdout.write("Downloading the Electron binary…\n")
  const result = spawnSync("node", ["install.js"], { cwd: electronDir, stdio: "inherit" })
  process.exit(result.status ?? 1)
}
