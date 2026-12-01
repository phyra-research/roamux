import type { Harness } from "./types.js"

/**
 * Per-harness headless-auth recipe (see docs/cloud-auth-spike.md §4).
 *
 * The sandbox runs the agent CLI with a DUMMY key in `keyEnv`. The provider's
 * egress proxy swaps in the real key (from its own secret store, named by
 * `modelKeySecretName`) on HTTPS requests to `modelHost`, so the real key never
 * enters the sandbox and never passes through roamux.
 */
export type HeadlessAuth = {
  /** npm package that provides the CLI. Installed during bootstrap. */
  npmPackage: string
  /** The binary bootstrap verifies (`<bin> --version`). */
  bin: string
  /** Env var the CLI reads its key from. Holds a dummy value in the sandbox. */
  keyEnv: string
  /** Default model API host (egress allowlist + header injection target). */
  modelHost: string
  /** Header the real key is injected into, and how it is formatted. */
  header: { name: string; format: (secretRef: string) => string }
}

export const DUMMY_MODEL_KEY = "roamux-egress-injected"

const RECIPES: Record<Exclude<Harness, "mock">, HeadlessAuth> = {
  "claude-code": {
    npmPackage: "@anthropic-ai/claude-code",
    bin: "claude",
    keyEnv: "ANTHROPIC_API_KEY",
    modelHost: "api.anthropic.com",
    header: { name: "x-api-key", format: (ref) => ref },
  },
  codex: {
    npmPackage: "@openai/codex",
    bin: "codex",
    keyEnv: "OPENAI_API_KEY",
    modelHost: "api.openai.com",
    header: { name: "authorization", format: (ref) => `Bearer ${ref}` },
  },
  opencode: {
    npmPackage: "opencode-ai",
    bin: "opencode",
    // OpenCode is bring-your-own-model; Anthropic is the default we template.
    keyEnv: "ANTHROPIC_API_KEY",
    modelHost: "api.anthropic.com",
    header: { name: "x-api-key", format: (ref) => ref },
  },
}

/** The recipe for a harness, or null for `mock` (needs no model). */
export function headlessAuthFor(harness: Harness): HeadlessAuth | null {
  return harness === "mock" ? null : RECIPES[harness]
}
