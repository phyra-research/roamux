import { z } from "zod"

/**
 * HostProvisioner: the fourth seam (#139), held to the same discipline as
 * HarnessAdapter. A provisioner creates and destroys the *machine* a roamux
 * host runs on (a local process, a Prime Intellect sandbox, a Sailbox). The
 * lifecycle code (`lifecycle.ts`), the CLI and the tests only ever see this
 * interface, so provider HTTP details stay in one file each.
 *
 * Bootstrap is the same on every provider:
 *   image → clone repo → install agent CLI → headless auth → start daemon → dial out
 * The resulting daemon dials out (§3.2) like a laptop and appears in
 * `list_hosts` like a laptop.
 *
 * Two secrets meet here and must never cross:
 *   - the roamux HOST CREDENTIAL (`HostCredential`): goes to the provider as a
 *     secret, so the daemon can dial out;
 *   - the MODEL KEY: never passes through roamux at all. A spec carries only its
 *     *name* in the provider's secret store (`modelKeySecretName`).
 */

export const ProviderIdSchema = z.enum(["local", "prime-intellect", "sail"])
export type ProviderId = z.infer<typeof ProviderIdSchema>

/**
 * `local` = same trust tier as a laptop. `third-party-sandbox` = the repo and
 * the agent run on someone else's machine. That is a DIFFERENT trust tier,
 * opt-in only and labelled in the UI.
 */
export const TrustTierSchema = z.enum(["local", "third-party-sandbox"])
export type TrustTier = z.infer<typeof TrustTierSchema>

export const HarnessSchema = z.enum(["mock", "claude-code", "codex", "opencode"])
export type Harness = z.infer<typeof HarnessSchema>

/** Normalized lifecycle state. Each provider maps its own enum onto this. */
export const ProvisionStateSchema = z.enum([
  "provisioning",
  "running",
  "paused",
  "stopped",
  "failed",
  "terminated",
])
export type ProvisionState = z.infer<typeof ProvisionStateSchema>

/** An env-var-style secret NAME (never a value), e.g. ANTHROPIC_API_KEY. */
export const SecretNameSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,127}$/, "secret name must look like ANTHROPIC_API_KEY")

/** https://…, ssh://…, git@host:org/repo(.git), or file://… (local provisioner only). */
const REPO_URL = /^(https:\/\/[^\s'"]+|ssh:\/\/[^\s'"]+|git@[\w.-]+:[\w./-]+|file:\/\/[^\s'"]+)$/

export const RepoSchema = z.object({
  url: z.string().regex(REPO_URL, "repo url must be https://, ssh://, git@host:path or file://"),
  /** Branch or tag to clone. Restricted charset: it is used in a shell script. */
  ref: z
    .string()
    .regex(/^[\w./-]{1,200}$/)
    .optional(),
})
export type Repo = z.infer<typeof RepoSchema>

export const ResourcesSchema = z.object({
  cpu: z.number().int().min(1).max(64).default(1),
  memoryGb: z.number().min(1).max(256).default(2),
  diskGb: z.number().min(2).max(1024).default(10),
})
export type Resources = z.infer<typeof ResourcesSchema>

/** Default lifetime cap: a billing backstop if teardown is ever missed. */
export const DEFAULT_MAX_LIFETIME_MINUTES = 24 * 60

/**
 * What to provision. It holds no secret values, so it is safe to log.
 * Validated at the trust boundary (CLI input in, provider request out).
 */
export const ProvisionSpecSchema = z
  .object({
    userId: z.string().min(1),
    hostId: z.string().min(1),
    name: z.string().min(1).max(64),
    /** roamux web/API base URL the daemon dials (heartbeat + Ably token). */
    apiUrl: z.string().url(),
    repo: RepoSchema,
    harness: HarnessSchema,
    /** NAME of the model key in the provider's own secret store. */
    modelKeySecretName: SecretNameSchema.optional(),
    /** Override the model API host (OpenCode can talk to many providers). */
    modelApiHost: z
      .string()
      .regex(/^[a-z0-9.-]+$/)
      .optional(),
    resources: ResourcesSchema.default({}),
    maxLifetimeMinutes: z
      .number()
      .int()
      .min(5)
      .max(7 * 24 * 60)
      .default(DEFAULT_MAX_LIFETIME_MINUTES),
  })
  .refine((s) => s.harness === "mock" || !!s.modelKeySecretName, {
    message: "a real harness needs modelKeySecretName (the model key's name in the provider)",
    path: ["modelKeySecretName"],
  })
export type ProvisionSpec = z.infer<typeof ProvisionSpecSchema>
export type ProvisionSpecInput = z.input<typeof ProvisionSpecSchema>

/**
 * The roamux host credential, minted by the control plane (device flow). Kept
 * out of `ProvisionSpec` on purpose so a spec can be logged freely.
 */
export const HostCredentialSchema = z.object({
  hostId: z.string().min(1),
  hostSecret: z.string().min(16),
  userId: z.string().min(1),
})
export type HostCredential = z.infer<typeof HostCredentialSchema>

/** A host as a provider sees it. `ref` is the provider's own id (sandbox id). */
export const ProvisionedHostSchema = z.object({
  provider: ProviderIdSchema,
  ref: z.string().min(1),
  hostId: z.string().min(1),
  userId: z.string().min(1),
  name: z.string(),
  state: ProvisionStateSchema,
  createdAt: z.string().optional(),
})
export type ProvisionedHost = z.infer<typeof ProvisionedHostSchema>

/** Where bootstrap failed. Shown to the user and used by the cleanup path. */
export const BootstrapStepSchema = z.enum([
  "credential",
  "image",
  "clone",
  "install",
  "auth",
  "daemon",
  "dial-out",
  "egress",
])
export type BootstrapStep = z.infer<typeof BootstrapStepSchema>

export interface HostProvisioner {
  readonly id: ProviderId
  readonly displayName: string
  readonly trustTier: TrustTier

  /** True only when the provider's config (API key, app id…) is present. */
  isConfigured(): boolean

  /**
   * Create the machine and start bootstrap. Resolves once the provider accepts
   * it. Dial-out is confirmed separately via the control plane. If create
   * itself fails partway, the provisioner must release what it created.
   */
  create(spec: ProvisionSpec, credential: HostCredential): Promise<ProvisionedHost>

  /** Current state, or null if the provider has no such machine any more. */
  status(ref: string): Promise<ProvisionedHost | null>

  pause(ref: string): Promise<void>
  resume(ref: string): Promise<void>

  /**
   * Stop the machine for good, which stops billing. MUST be idempotent: an
   * unknown or already-terminated ref resolves. Throw `ProvisionerError` with
   * `retryable` set on transient failures so `teardownWithRetry` can retry.
   */
  teardown(ref: string): Promise<void>

  /** Every roamux machine this provider holds for `userId` (leak detection). */
  list(filter: { userId: string }): Promise<ProvisionedHost[]>

  /** Replace the machine's egress allowlist (post-bootstrap lock-down). */
  lockEgress?(ref: string, allowlist: string[]): Promise<void>
}

export class ProvisionerError extends Error {
  constructor(
    message: string,
    readonly opts: { retryable?: boolean; notFound?: boolean; status?: number } = {},
  ) {
    super(message)
    this.name = "ProvisionerError"
  }
  get retryable(): boolean {
    return this.opts.retryable ?? false
  }
  get notFound(): boolean {
    return this.opts.notFound ?? false
  }
}

/** A bootstrap failure, tagged with the step it failed at. */
export class ProvisionError extends Error {
  constructor(
    readonly step: BootstrapStep,
    message: string,
    override readonly cause?: unknown,
  ) {
    super(`${step}: ${message}`)
    this.name = "ProvisionError"
  }
}
