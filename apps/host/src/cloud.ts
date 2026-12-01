import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  type HostCredential,
  type HostProvisioner,
  HttpControlPlane,
  LocalProvisioner,
  PrimeIntellectProvisioner,
  type ProviderId,
  ProviderIdSchema,
  type ProvisionSpecInput,
  Redactor,
  SailProvisioner,
  findOrphans,
  provisionHost,
  teardownHost,
  teardownWithRetry,
} from "@openremote/provisioners"
import { z } from "zod"
import { IS_PACKAGED, loadConfig } from "./config.js"

/**
 * `roamux cloud …`: provision hosts on a machine you don't own (#139).
 * Runs on the user's laptop with the user's own provider key (PRIME_API_KEY,
 * SAIL_API_KEY). Provider keys and model keys never reach roamux servers. The
 * control plane only mints a host credential via the device flow.
 *
 * Records of provisioned hosts (incl. their host credential, needed to revoke
 * at teardown) live in ~/.roamux/cloud-hosts.json, mode 0600, like
 * `roamux login`'s own credential.
 */

const ROAMUX_DIR = join(homedir(), ".roamux")

// ── records ──────────────────────────────────────────────────────────────────

const CloudRecordSchema = z.object({
  provider: ProviderIdSchema,
  /** Provider ref, empty until the machine exists. */
  ref: z.string(),
  name: z.string(),
  apiUrl: z.string(),
  hostId: z.string(),
  userId: z.string(),
  hostSecret: z.string(),
  createdAt: z.string(),
})
export type CloudRecord = z.infer<typeof CloudRecordSchema>

export class CloudRecords {
  constructor(private readonly path = join(ROAMUX_DIR, "cloud-hosts.json")) {}

  all(): CloudRecord[] {
    if (!existsSync(this.path)) return []
    const parsed = z.array(CloudRecordSchema).safeParse(JSON.parse(readFileSync(this.path, "utf8")))
    return parsed.success ? parsed.data : []
  }

  upsert(rec: CloudRecord): void {
    this.write([...this.all().filter((r) => r.hostId !== rec.hostId), rec])
  }

  remove(hostId: string): void {
    this.write(this.all().filter((r) => r.hostId !== hostId))
  }

  private write(recs: CloudRecord[]): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    writeFileSync(this.path, JSON.stringify(recs, null, 2), { mode: 0o600 })
    chmodSync(this.path, 0o600)
  }
}

// ── args ─────────────────────────────────────────────────────────────────────

export function parseFlags(argv: string[]): { positional: string[]; flags: Map<string, string> } {
  const flags = new Map<string, string>()
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    if (!a.startsWith("--")) {
      positional.push(a)
      continue
    }
    const [k, inline] = a.slice(2).split("=", 2) as [string, string | undefined]
    const next = argv[i + 1]
    if (inline !== undefined) flags.set(k, inline)
    else if (next !== undefined && !next.startsWith("--")) {
      flags.set(k, next)
      i++
    } else flags.set(k, "true")
  }
  return { positional, flags }
}

// ── providers ────────────────────────────────────────────────────────────────

function daemonCommand(): string[] {
  // A packaged binary runs itself; from source, run the host entry with bun.
  return IS_PACKAGED
    ? [process.execPath, "host"]
    : [process.execPath, resolve(import.meta.dir, "index.ts"), "host"]
}

/** Every provider, configured or not (unconfigured ones refuse to provision). */
export function buildProvisioners(root = ROAMUX_DIR): Record<ProviderId, HostProvisioner> {
  const passthrough = ["TRANSPORT", "RELAY_URL", "HOST_PAIRING_TOKEN", "WEB_URL"]
  const extraEnv: Record<string, string> = { ABLY_AUTH: "host-token" }
  for (const k of passthrough) {
    const v = process.env[k]
    if (v) extraEnv[k] = v
  }
  return {
    local: new LocalProvisioner({
      stateDir: join(root, "cloud", "local"),
      daemonCommand: daemonCommand(),
      extraEnv,
    }),
    "prime-intellect": new PrimeIntellectProvisioner(),
    sail: new SailProvisioner(),
  }
}

const TRUST_WARNING = `
  ⚠  Different trust tier: third-party sandbox

  This host runs on {provider}'s machines, not yours. Your repository and
  the agent's work will live in their sandbox, and your model key will
  be used from it (injected by {provider} from your own account; roamux
  never sees it). Egress is locked to roamux + Ably + your repo remote +
  the model API.

  Billing runs on your {provider} account until \`roamux cloud down\`.
  Lifetime is capped at {hours}h as a backstop.
`

async function confirmThirdParty(provider: HostProvisioner, hours: number, accepted: boolean) {
  console.log(
    TRUST_WARNING.replaceAll("{provider}", provider.displayName).replace("{hours}", String(hours)),
  )
  if (accepted) return
  if (!process.stdin.isTTY) {
    throw new Error("pass --accept-third-party to confirm (non-interactive)")
  }
  process.stdout.write("  Type 'yes' to continue: ")
  for await (const line of console) {
    if (line.trim() === "yes") return
    break
  }
  throw new Error("cancelled")
}

// ── commands ─────────────────────────────────────────────────────────────────

const USAGE = `
  Usage:
    roamux cloud up --repo <url> [--provider local|prime-intellect|sail]
                    [--harness claude-code|codex|opencode|mock] [--model-secret NAME]
                    [--ref <branch>] [--name <name>] [--max-hours <n>] [--accept-third-party]
    roamux cloud ls                 List your provisioned hosts (flags leaked machines)
    roamux cloud down <hostId>      Tear down a host (stops billing) and revoke it
    roamux cloud pause|resume <hostId>
    roamux cloud cleanup            Tear down machines with no live roamux host

  The model key is NOT passed here. Store it in your provider first, e.g.
    prime secret create ANTHROPIC_API_KEY     (Prime Intellect)
    PUT /v1/secrets/ANTHROPIC_API_KEY         (Sail)
  and name it with --model-secret. See docs/cloud-hosts.md.
`

export async function cloudCommand(argv: string[]): Promise<void> {
  try {
    await runCloud(argv)
  } catch (err) {
    console.error(`\n  ✗ ${(err as Error).message}\n`)
    process.exitCode = 1
  }
}

async function runCloud(argv: string[]): Promise<void> {
  const { positional, flags } = parseFlags(argv)
  const [sub, target] = positional
  const records = new CloudRecords()
  const provisioners = buildProvisioners()
  const redactor = new Redactor()
  for (const r of records.all()) redactor.add(r.hostSecret)
  const log = redactor.wrap((m: string) => console.log(`  ${m}`))

  const byId = (id: string | undefined): CloudRecord => {
    const rec = records.all().find((r) => r.hostId === id || r.ref === id)
    if (!rec)
      throw new Error(`no provisioned host ${id ?? "(missing id)"}. See \`roamux cloud ls\``)
    return rec
  }
  const credOf = (r: CloudRecord): HostCredential => ({
    hostId: r.hostId,
    hostSecret: r.hostSecret,
    userId: r.userId,
  })

  switch (sub) {
    case "up": {
      const provider = provisioners[ProviderIdSchema.parse(flags.get("provider") ?? "local")]
      const hours = Number(flags.get("max-hours") ?? 24)
      if (provider.trustTier === "third-party-sandbox") {
        await confirmThirdParty(provider, hours, flags.get("accept-third-party") === "true")
      }
      const apiUrl = (process.env.OPENREMOTE_API_URL ?? loadConfig().webUrl).replace(/\/$/, "")
      const name = flags.get("name") ?? `cloud-${provider.id}`
      const repo = flags.get("repo")
      if (!repo) throw new Error("--repo is required")
      const spec: Omit<ProvisionSpecInput, "hostId" | "userId"> = {
        name,
        apiUrl,
        repo: { url: repo, ...(flags.get("ref") ? { ref: flags.get("ref") } : {}) },
        harness: (flags.get("harness") ?? "mock") as ProvisionSpecInput["harness"],
        ...(flags.get("model-secret") ? { modelKeySecretName: flags.get("model-secret") } : {}),
        maxLifetimeMinutes: Math.round(hours * 60),
      }
      const createdAt = new Date().toISOString()
      const { host } = await provisionHost({
        provisioner: provider,
        controlPlane: new HttpControlPlane({
          apiUrl,
          onUserCode: (code, url) => {
            console.log(
              `\n  Approve this cloud host in your browser:\n\n    ${url}\n    code: ${code}\n`,
            )
          },
        }),
        spec,
        log,
        onCredential: (cred) => {
          redactor.add(cred.hostSecret)
          records.upsert({ provider: provider.id, ref: "", name, apiUrl, createdAt, ...cred })
        },
      }).catch((err) => {
        // provisionHost already tore down + revoked; drop the pending record.
        for (const r of records.all())
          if (r.ref === "" && r.createdAt === createdAt) records.remove(r.hostId)
        throw err
      })
      const rec = records.all().find((r) => r.hostId === host.hostId)
      if (rec) records.upsert({ ...rec, ref: host.ref })
      console.log(`\n  ✓ ${name} is online (host ${host.hostId}). It's in your roamux host list.`)
      console.log(`    Stop it (and its billing) with: roamux cloud down ${host.hostId}\n`)
      return
    }
    case "ls": {
      const recs = records.all()
      const users = [...new Set(recs.map((r) => r.userId))]
      for (const p of Object.values(provisioners)) {
        if (!p.isConfigured()) continue
        const machines = (await Promise.all(users.map((u) => p.list({ userId: u })))).flat()
        const orphans = new Set(
          findOrphans(
            machines,
            recs.map((r) => r.hostId),
          ).map((o) => o.ref),
        )
        for (const m of machines) {
          const flag = orphans.has(m.ref) ? "  ← LEAKED: run `roamux cloud cleanup`" : ""
          console.log(`  ${p.id.padEnd(16)} ${m.state.padEnd(12)} ${m.hostId}  ${m.name}${flag}`)
        }
        for (const r of recs.filter((r) => r.provider === p.id)) {
          if (!machines.some((m) => m.hostId === r.hostId)) {
            console.log(`  ${p.id.padEnd(16)} ${"gone".padEnd(12)} ${r.hostId}  ${r.name}`)
          }
        }
      }
      if (recs.length === 0) console.log("  No provisioned hosts.")
      return
    }
    case "down": {
      const rec = records.all().find((r) => r.hostId === target || r.ref === target)
      if (!rec) {
        // Idempotent: nothing recorded means nothing left to stop.
        console.log(`  ✓ nothing to tear down for ${target ?? "(missing id)"} (already gone)`)
        return
      }
      const provider = provisioners[rec.provider]
      if (rec.ref) {
        await teardownHost({
          provisioner: provider,
          controlPlane: new HttpControlPlane({ apiUrl: rec.apiUrl }),
          credential: credOf(rec),
          ref: rec.ref,
        })
      } else {
        await new HttpControlPlane({ apiUrl: rec.apiUrl }).revoke(credOf(rec))
      }
      records.remove(rec.hostId)
      console.log(`  ✓ ${rec.name} torn down and revoked. Billing stopped.`)
      return
    }
    case "pause":
    case "resume": {
      const rec = byId(target)
      await provisioners[rec.provider][sub](rec.ref)
      console.log(`  ✓ ${rec.name} ${sub}d`)
      return
    }
    case "cleanup": {
      const recs = records.all()
      const live = recs.filter((r) => r.ref !== "").map((r) => r.hostId)
      const users = [...new Set(recs.map((r) => r.userId))]
      let n = 0
      for (const p of Object.values(provisioners)) {
        if (!p.isConfigured()) continue
        const machines = (await Promise.all(users.map((u) => p.list({ userId: u })))).flat()
        for (const o of findOrphans(machines, live)) {
          log(`tearing down leaked ${p.id} machine ${o.ref} (host ${o.hostId})`)
          await teardownWithRetry(p, o.ref)
          const rec = recs.find((r) => r.hostId === o.hostId)
          if (rec) {
            await new HttpControlPlane({ apiUrl: rec.apiUrl }).revoke(credOf(rec)).catch(() => {})
            records.remove(rec.hostId)
          }
          n++
        }
      }
      console.log(`  ✓ cleanup done (${n} machine${n === 1 ? "" : "s"} torn down)`)
      return
    }
    default:
      console.log(USAGE)
      if (sub !== undefined) process.exitCode = 1
  }
}
