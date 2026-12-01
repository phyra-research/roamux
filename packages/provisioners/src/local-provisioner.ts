import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { headlessAuthFor } from "./headless-auth.js"
import { Redactor } from "./redact.js"
import {
  type HostCredential,
  type HostProvisioner,
  ProvisionError,
  type ProvisionSpec,
  type ProvisionedHost,
  ProvisionerError,
} from "./types.js"

/**
 * LocalProvisioner: the free, testable HostProvisioner. The "machine" is a
 * local `roamux host` process in its own workdir, bootstrapped exactly like a
 * cloud sandbox: clone repo → check agent CLI → start daemon → dial out.
 * Same trust tier as a laptop: nothing leaves the machine.
 *
 * Every machine has a state file under `stateDir` labelled with its owner, so
 * `list({userId})` finds leftovers after a crash (leak detection), the same
 * way a cloud provider's label filter does.
 */
export type LocalProvisionerOptions = {
  /** Where workdirs + state files live, e.g. ~/.roamux/cloud/local. */
  stateDir: string
  /** How to run the daemon, e.g. ["roamux", "host"] or [bun, ".../index.ts", "host"]. */
  daemonCommand: string[]
  /** Extra daemon env (TRANSPORT, RELAY_URL, HOST_PAIRING_TOKEN…). Never secrets. */
  extraEnv?: Record<string, string>
  /**
   * Receive daemon output lines (already scrubbed of the host secret). If
   * omitted, output goes to `<workdir>/daemon.log` and the daemon outlives
   * the calling process (CLI use).
   */
  onOutput?: (line: string) => void
  /** How long the daemon must stay up to count as started. */
  readyMs?: number
}

const StateSchema = z.object({
  ref: z.string(),
  hostId: z.string(),
  userId: z.string(),
  name: z.string(),
  pid: z.number().int(),
  workdir: z.string(),
  paused: z.boolean().default(false),
  createdAt: z.string(),
})
type State = z.infer<typeof StateSchema>

export class LocalProvisioner implements HostProvisioner {
  readonly id = "local" as const
  readonly displayName = "Local process"
  readonly trustTier = "local" as const
  private readonly procs = new Map<string, Bun.Subprocess>()

  constructor(private readonly opts: LocalProvisionerOptions) {
    mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 })
  }

  isConfigured(): boolean {
    return this.opts.daemonCommand.length > 0
  }

  async create(spec: ProvisionSpec, cred: HostCredential): Promise<ProvisionedHost> {
    const ref = `local-${spec.hostId}`
    const workdir = join(this.opts.stateDir, ref)
    mkdirSync(workdir, { recursive: true, mode: 0o700 })
    const redactor = new Redactor().add(cred.hostSecret)
    try {
      await this.clone(spec, join(workdir, "repo"))
      await this.checkHarness(spec)
      const proc = this.startDaemon(spec, cred, workdir, redactor)
      this.procs.set(ref, proc)
      const state: State = {
        ref,
        hostId: spec.hostId,
        userId: spec.userId,
        name: spec.name,
        pid: proc.pid,
        workdir,
        paused: false,
        createdAt: new Date().toISOString(),
      }
      this.writeState(state)
      await this.waitStarted(proc)
      return this.toHost(state)
    } catch (err) {
      await this.teardown(ref).catch(() => {})
      rmSync(workdir, { recursive: true, force: true })
      if (err instanceof ProvisionError) throw err
      throw new ProvisionError("daemon", redactor.scrub((err as Error).message), err)
    }
  }

  private async clone(spec: ProvisionSpec, dest: string): Promise<void> {
    const args = ["git", "clone", "--depth", "1"]
    if (spec.repo.ref) args.push("--branch", spec.repo.ref)
    args.push("--", spec.repo.url, dest)
    // argv, no shell. GIT_TERMINAL_PROMPT=0 so a private repo fails fast
    // instead of hanging on a credential prompt.
    const proc = Bun.spawn(args, {
      stdout: "ignore",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GIT_TERMINAL_PROMPT: "0" },
    })
    if ((await proc.exited) !== 0) {
      const why = (await new Response(proc.stderr).text()).trim().split("\n").at(-1) ?? ""
      throw new ProvisionError("clone", `git clone failed: ${why}`)
    }
  }

  private async checkHarness(spec: ProvisionSpec): Promise<void> {
    const auth = headlessAuthFor(spec.harness)
    if (!auth) return
    // Local hosts use the user's own installed + signed-in CLI; we never
    // install anything globally on their machine.
    if (!Bun.which(auth.bin)) {
      throw new ProvisionError(
        "install",
        `${auth.bin} is not installed (npm i -g ${auth.npmPackage})`,
      )
    }
  }

  private startDaemon(
    spec: ProvisionSpec,
    cred: HostCredential,
    workdir: string,
    redactor: Redactor,
  ): Bun.Subprocess {
    // A minimal env, NOT process.env: the daemon gets exactly what it needs,
    // so unrelated secrets in the caller's shell never reach it.
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      AGENT_ADAPTER: spec.harness,
      DEFAULT_PROJECT_PATH: join(workdir, "repo"),
      HOST_DB_PATH: join(workdir, "host.sqlite"),
      HOST_NAME: spec.name,
      ROAMUX_HOST_ID: cred.hostId,
      ROAMUX_HOST_SECRET: cred.hostSecret,
      ROAMUX_USER_ID: cred.userId,
      ROAMUX_API_URL: spec.apiUrl,
      ...this.opts.extraEnv,
    }
    const onOutput = this.opts.onOutput
    if (!onOutput) {
      const logFile = Bun.file(join(workdir, "daemon.log"))
      const proc = Bun.spawn(this.opts.daemonCommand, {
        cwd: workdir,
        env,
        stdout: logFile,
        stderr: logFile,
      })
      proc.unref()
      return proc
    }
    const proc = Bun.spawn(this.opts.daemonCommand, {
      cwd: workdir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder()
      let buf = ""
      for await (const chunk of stream) {
        buf += decoder.decode(chunk, { stream: true })
        const lines = buf.split("\n")
        buf = lines.pop() ?? ""
        for (const line of lines) onOutput(redactor.scrub(line))
      }
      if (buf) onOutput(redactor.scrub(buf))
    }
    void pump(proc.stdout as ReadableStream<Uint8Array>)
    void pump(proc.stderr as ReadableStream<Uint8Array>)
    return proc
  }

  private async waitStarted(proc: Bun.Subprocess): Promise<void> {
    const exited = await Promise.race([
      proc.exited.then((code) => ({ code })),
      new Promise<null>((r) => setTimeout(() => r(null), this.opts.readyMs ?? 500)),
    ])
    if (exited)
      throw new ProvisionError("daemon", `daemon exited during startup (code ${exited.code})`)
  }

  async status(ref: string): Promise<ProvisionedHost | null> {
    const state = this.readState(ref)
    return state ? this.toHost(state) : null
  }

  async pause(ref: string): Promise<void> {
    const state = this.mustState(ref)
    this.signal(state, "SIGSTOP")
    this.writeState({ ...state, paused: true })
  }

  async resume(ref: string): Promise<void> {
    const state = this.mustState(ref)
    this.signal(state, "SIGCONT")
    this.writeState({ ...state, paused: false })
  }

  async teardown(ref: string): Promise<void> {
    const state = this.readState(ref)
    if (!state) return // idempotent
    if (this.alive(state)) {
      if (state.paused) this.signal(state, "SIGCONT")
      this.signal(state, "SIGTERM")
      const deadline = Date.now() + 3000
      while (this.alive(state) && Date.now() < deadline) await Bun.sleep(25)
      if (this.alive(state)) this.signal(state, "SIGKILL")
    }
    this.procs.delete(ref)
    rmSync(state.workdir, { recursive: true, force: true })
    rmSync(this.statePath(ref), { force: true })
  }

  async list(filter: { userId: string }): Promise<ProvisionedHost[]> {
    const out: ProvisionedHost[] = []
    for (const f of readdirSync(this.opts.stateDir)) {
      if (!f.endsWith(".json")) continue
      const state = this.readState(f.slice(0, -5))
      if (state && state.userId === filter.userId) out.push(this.toHost(state))
    }
    return out
  }

  // ── state files ────────────────────────────────────────────────────────────

  private statePath(ref: string): string {
    if (!/^[\w.-]+$/.test(ref)) throw new ProvisionerError(`bad ref ${ref}`)
    return join(this.opts.stateDir, `${ref}.json`)
  }

  private readState(ref: string): State | null {
    const p = this.statePath(ref)
    if (!existsSync(p)) return null
    const parsed = StateSchema.safeParse(JSON.parse(readFileSync(p, "utf8")))
    return parsed.success ? parsed.data : null
  }

  private mustState(ref: string): State {
    const s = this.readState(ref)
    if (!s) throw new ProvisionerError(`no such host ${ref}`, { notFound: true })
    return s
  }

  private writeState(state: State): void {
    writeFileSync(this.statePath(state.ref), JSON.stringify(state), { mode: 0o600 })
  }

  private alive(state: State): boolean {
    const proc = this.procs.get(state.ref)
    if (proc) return proc.exitCode === null && proc.signalCode === null
    try {
      process.kill(state.pid, 0)
      return true
    } catch {
      return false
    }
  }

  private signal(state: State, sig: NodeJS.Signals): void {
    try {
      process.kill(state.pid, sig)
    } catch {
      // already gone
    }
  }

  private toHost(state: State): ProvisionedHost {
    const alive = this.alive(state)
    return {
      provider: "local",
      ref: state.ref,
      hostId: state.hostId,
      userId: state.userId,
      name: state.name,
      state: alive ? (state.paused ? "paused" : "running") : "stopped",
      createdAt: state.createdAt,
    }
  }
}
