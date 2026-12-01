import { z } from "zod"

/**
 * Read `capabilities.provisioned` (set by /api/host/provisioned, #139) off a
 * host row. Validated with Zod because it's jsonb: anything malformed is
 * treated as a plain (laptop) host.
 */
const Provisioned = z.object({
  provider: z.enum(["local", "prime-intellect", "sail"]),
  trustTier: z.enum(["local", "third-party-sandbox"]),
})
export type ProvisionedInfo = z.infer<typeof Provisioned> & { label: string }

const LABEL: Record<ProvisionedInfo["provider"], string> = {
  local: "Local sandbox",
  "prime-intellect": "Prime Intellect",
  sail: "Sail",
}

export function provisionedInfo(capabilities: unknown): ProvisionedInfo | null {
  const parsed = z.object({ provisioned: Provisioned }).safeParse(capabilities)
  if (!parsed.success) return null
  const p = parsed.data.provisioned
  return { ...p, label: LABEL[p.provider] }
}
