import { egressAllowlist } from "./egress.js"
import { Redactor } from "./redact.js"
import {
  type HostCredential,
  type HostProvisioner,
  ProvisionError,
  type ProvisionSpec,
  type ProvisionSpecInput,
  ProvisionSpecSchema,
  type ProvisionedHost,
  ProvisionerError,
} from "./types.js"

/**
 * The control-plane side of provisioning: what the lifecycle needs from the
 * roamux API. The CLI uses `HttpControlPlane` (device flow + host-credential
 * routes); tests use the in-memory fake. Every call is scoped by a host
 * credential that the device flow tied to exactly one user, so one user can
 * never record, poll or revoke another user's host.
 */
export interface ControlPlane {
  /** Mint a host + credential for the signed-in user (device flow). */
  issueCredential(name: string): Promise<HostCredential>
  /** Tag the host as provisioned (provider, ref, trust tier). Metadata only. */
  recordProvisioned(
    cred: HostCredential,
    meta: { provider: string; ref: string; trustTier: string },
  ): Promise<void>
  /** Has the daemon dialed out and reported online? */
  isOnline(cred: HostCredential): Promise<boolean>
  /** Revoke the host credential (the host can no longer get Ably tokens). */
  revoke(cred: HostCredential): Promise<void>
}

export type LifecycleOptions = {
  log?: (msg: string) => void
  sleep?: (ms: number) => Promise<void>
  /** How long to wait for the daemon to report online. */
  onlineTimeoutMs?: number
  pollMs?: number
  /**
   * Called as soon as the credential exists, BEFORE any machine is created.
   * The CLI persists a record here, so a crash mid-provision still leaves
   * something `roamux cloud cleanup` can find and tear down.
   */
  onCredential?: (cred: HostCredential) => void | Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/**
 * Provision a host in one call: credential → create → record → wait online →
 * lock egress. On failure at ANY step, everything created so far is torn down
 * and the credential revoked before the error is rethrown, so a failed
 * provision leaves nothing billing and nothing able to dial in.
 */
export async function provisionHost(
  args: {
    provisioner: HostProvisioner
    controlPlane: ControlPlane
    spec: Omit<ProvisionSpecInput, "hostId" | "userId">
  } & LifecycleOptions,
): Promise<{ host: ProvisionedHost; credential: HostCredential }> {
  const { provisioner, controlPlane: cp } = args
  const redactor = new Redactor()
  const log = redactor.wrap(args.log ?? (() => {}))
  const sleep = args.sleep ?? defaultSleep

  if (!provisioner.isConfigured()) {
    throw new ProvisionError("credential", `${provisioner.displayName} is not configured`)
  }

  let cred: HostCredential
  try {
    cred = await cp.issueCredential(args.spec.name)
  } catch (err) {
    throw new ProvisionError("credential", "could not obtain a host credential", err)
  }
  redactor.add(cred.hostSecret)

  let spec: ProvisionSpec
  let host: ProvisionedHost | undefined
  let step: ProvisionError["step"] = "image"
  try {
    await args.onCredential?.(cred)
    spec = ProvisionSpecSchema.parse({ ...args.spec, hostId: cred.hostId, userId: cred.userId })
    log(`provisioning ${spec.name} on ${provisioner.displayName} (host ${cred.hostId})`)
    host = await provisioner.create(spec, cred)
    log(`created ${host.ref}; waiting for the daemon to dial out`)

    step = "dial-out"
    await cp.recordProvisioned(cred, {
      provider: provisioner.id,
      ref: host.ref,
      trustTier: provisioner.trustTier,
    })
    await waitUntilOnline(provisioner, cp, cred, host.ref, {
      sleep,
      timeoutMs: args.onlineTimeoutMs ?? 10 * 60_000,
      pollMs: args.pollMs ?? 2000,
    })

    if (provisioner.lockEgress) {
      step = "egress"
      await provisioner.lockEgress(
        host.ref,
        egressAllowlist({
          apiUrl: spec.apiUrl,
          repoUrl: spec.repo.url,
          harness: spec.harness,
          modelApiHost: spec.modelApiHost,
          phase: "run",
        }),
      )
      log("egress locked to dial-out + repo remote + model API")
    }
    log(`${spec.name} is online`)
    return { host, credential: cred }
  } catch (err) {
    const failedAt = err instanceof ProvisionError ? err.step : step
    log(`provision failed at ${failedAt}: ${redactor.scrub(String((err as Error).message))}`)
    await cleanupFailed(provisioner, cp, cred, host?.ref, { log, sleep })
    if (err instanceof ProvisionError) throw err
    throw new ProvisionError(failedAt, redactor.scrub((err as Error).message), err)
  }
}

async function waitUntilOnline(
  provisioner: HostProvisioner,
  cp: ControlPlane,
  cred: HostCredential,
  ref: string,
  opts: { sleep: (ms: number) => Promise<void>; timeoutMs: number; pollMs: number },
): Promise<void> {
  const deadline = Date.now() + opts.timeoutMs
  while (Date.now() < deadline) {
    if (await cp.isOnline(cred)) return
    // Fail fast if the machine died during bootstrap instead of waiting out
    // the whole timeout.
    const st = await provisioner.status(ref)
    if (!st || st.state === "failed" || st.state === "stopped" || st.state === "terminated") {
      throw new ProvisionError("daemon", `machine ${st?.state ?? "disappeared"} before dialing out`)
    }
    await opts.sleep(opts.pollMs)
  }
  throw new ProvisionError("dial-out", "daemon did not report online in time")
}

/** Best-effort rollback after a failed provision. Never throws. */
async function cleanupFailed(
  provisioner: HostProvisioner,
  cp: ControlPlane,
  cred: HostCredential,
  ref: string | undefined,
  opts: { log: (msg: string) => void; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  // A create that threw may still have left a machine behind; find it by the
  // host id it was labelled with.
  const refs = new Set<string>(ref ? [ref] : [])
  try {
    for (const h of await provisioner.list({ userId: cred.userId })) {
      if (h.hostId === cred.hostId) refs.add(h.ref)
    }
  } catch {
    // listing is best-effort here; the explicit ref (if any) is still torn down
  }
  for (const r of refs) {
    try {
      await teardownWithRetry(provisioner, r, opts)
    } catch (err) {
      opts.log(`cleanup: could not tear down ${r}: ${(err as Error).message}`)
    }
  }
  try {
    await cp.revoke(cred)
  } catch (err) {
    opts.log(`cleanup: could not revoke host credential: ${(err as Error).message}`)
  }
}

export class TeardownFailedError extends Error {
  constructor(
    readonly ref: string,
    cause: unknown,
  ) {
    super(
      `teardown of ${ref} did not complete. It may still be billing. Run \`roamux cloud cleanup\`.`,
    )
    this.name = "TeardownFailedError"
    this.cause = cause
  }
}

/**
 * Tear down with retries and verification, so billing really stops. A
 * not-found or terminated machine counts as success (idempotent). After the
 * call succeeds, `status` is re-checked; a machine still running is retried.
 */
export async function teardownWithRetry(
  provisioner: HostProvisioner,
  ref: string,
  opts: { attempts?: number; baseDelayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const attempts = opts.attempts ?? 5
  const sleep = opts.sleep ?? defaultSleep
  let lastErr: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      await provisioner.teardown(ref)
      const st = await provisioner.status(ref)
      if (!st || st.state === "terminated" || st.state === "stopped") return
      lastErr = new Error(`still ${st.state} after teardown`)
    } catch (err) {
      if (err instanceof ProvisionerError && err.notFound) return
      if (err instanceof ProvisionerError && !err.retryable) throw new TeardownFailedError(ref, err)
      lastErr = err
    }
    await sleep((opts.baseDelayMs ?? 500) * 2 ** i)
  }
  throw new TeardownFailedError(ref, lastErr)
}

/**
 * Tear down a host the caller owns, then revoke its credential. Ownership is
 * checked against the provider's own per-user listing, so a ref belonging to
 * another user is refused rather than destroyed.
 */
export async function teardownHost(args: {
  provisioner: HostProvisioner
  controlPlane: ControlPlane
  credential: HostCredential
  ref: string
  sleep?: (ms: number) => Promise<void>
}): Promise<void> {
  const owned = await args.provisioner.list({ userId: args.credential.userId })
  const match = owned.find((h) => h.ref === args.ref)
  if (match && match.hostId !== args.credential.hostId) {
    throw new ProvisionError("credential", "credential does not match this machine")
  }
  if (!match) {
    // Unknown to this user: either already gone (idempotent) or someone
    // else's. Either way, don't touch it.
    const st = await args.provisioner.status(args.ref)
    if (st && st.userId !== args.credential.userId) {
      throw new ProvisionError("credential", "machine belongs to another user")
    }
  }
  if (match) await teardownWithRetry(args.provisioner, args.ref, { sleep: args.sleep })
  await args.controlPlane.revoke(args.credential)
}

/**
 * Leak detection: machines the provider is still running (and billing) for
 * this user that no known, live roamux host accounts for.
 */
export function findOrphans(
  providerHosts: ProvisionedHost[],
  knownLiveHostIds: Iterable<string>,
): ProvisionedHost[] {
  const known = new Set(knownLiveHostIds)
  return providerHosts.filter((h) => h.state !== "terminated" && !known.has(h.hostId))
}
