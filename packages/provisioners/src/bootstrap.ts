import { DUMMY_MODEL_KEY, headlessAuthFor } from "./headless-auth.js"
import type { ProvisionSpec } from "./types.js"

/**
 * The bootstrap script a cloud sandbox runs on start:
 *   clone repo → install agent CLI + roamux daemon → headless auth → start daemon
 * The daemon then dials out on its own.
 *
 * It contains NO secret values. It only names env vars the provider injects
 * from its secret store (ROAMUX_HOST_SECRET, optionally ROAMUX_GIT_TOKEN), and
 * the model key is a dummy that the provider's egress proxy replaces. A test
 * asserts this, because providers store and show start commands in plain text.
 *
 * Every interpolated value is single-quoted with `shq`, and the spec's fields
 * are already restricted by Zod (repo url/ref charset, harness enum…).
 */

/**
 * The cloud daemon build: same `roamux` CLI but with NO baked root Ably key.
 * It authenticates with ABLY_AUTH=host-token instead.
 */
export const DEFAULT_CLOUD_DAEMON_URL =
  "https://github.com/phyra-research/roamux/releases/latest/download/roamux-cloud-linux-x64"

export type BootstrapOptions = {
  /** Where to download the roamux daemon binary from. */
  daemonUrl?: string
  /** Provider's egress-proxy CA bundle, trusted so header injection works. */
  caCertPath?: string
}

/** POSIX single-quote a value for a shell script. */
export function shq(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

export function bootstrapScript(spec: ProvisionSpec, opts: BootstrapOptions = {}): string {
  const auth = headlessAuthFor(spec.harness)
  const daemonUrl = opts.daemonUrl ?? DEFAULT_CLOUD_DAEMON_URL
  const branch = spec.repo.ref ? `--branch ${shq(spec.repo.ref)} ` : ""

  const lines = [
    "#!/bin/sh",
    "# roamux cloud host bootstrap (#139). No secrets in this file. They come",
    "# from the provider's secret store as env vars.",
    "set -eu",
    "umask 077",
    'step() { echo "[roamux-bootstrap] step=$1"; }',
    'fail() { echo "[roamux-bootstrap] failed step=$1" >&2; exit 1; }',
    ': "${ROAMUX_HOST_ID:?missing}" "${ROAMUX_HOST_SECRET:?missing}" "${ROAMUX_USER_ID:?missing}"',
    'WORK="${HOME:-/root}/roamux"',
    'mkdir -p "$WORK"',
    "",
    "step clone",
    // A private repo: the provider injects ROAMUX_GIT_TOKEN; git reads it via a
    // credential helper, so it never lands in .git/config or argv.
    'if [ -n "${ROAMUX_GIT_TOKEN:-}" ]; then',
    `  git -c credential.helper='!f() { echo username=x-access-token; echo "password=$ROAMUX_GIT_TOKEN"; }; f' clone --depth 1 ${branch}-- ${shq(spec.repo.url)} "$WORK/repo" || fail clone`,
    "else",
    `  git clone --depth 1 ${branch}-- ${shq(spec.repo.url)} "$WORK/repo" || fail clone`,
    "fi",
    "",
    "step install",
    ...(auth ? [`npm install -g ${shq(auth.npmPackage)} || fail install`] : []),
    `curl -fsSL ${shq(daemonUrl)} -o "$WORK/roamux" || fail install`,
    'chmod 700 "$WORK/roamux"',
    "",
    "step auth",
    ...(auth
      ? [
          `export ${auth.keyEnv}="\${${auth.keyEnv}:-${DUMMY_MODEL_KEY}}"`,
          ...(opts.caCertPath
            ? [
                `if [ -f ${shq(opts.caCertPath)} ]; then export NODE_EXTRA_CA_CERTS=${shq(opts.caCertPath)}; fi`,
              ]
            : []),
          `${auth.bin} --version >/dev/null || fail auth`,
        ]
      : []),
    "",
    "step daemon",
    `export AGENT_ADAPTER=${shq(spec.harness)} TRANSPORT=ably ABLY_AUTH=host-token`,
    `export ROAMUX_API_URL=${shq(spec.apiUrl)} HOST_NAME=${shq(spec.name)}`,
    'export DEFAULT_PROJECT_PATH="$WORK/repo" HOST_DB_PATH="$WORK/host.sqlite"',
    'exec "$WORK/roamux" host',
  ]
  return `${lines.join("\n")}\n`
}
