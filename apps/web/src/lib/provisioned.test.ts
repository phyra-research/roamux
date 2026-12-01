import { expect, test } from "bun:test"
import { provisionedInfo } from "./provisioned"

test("provisionedInfo reads the tag and ignores anything else", () => {
  expect(
    provisionedInfo({
      provisioned: { provider: "prime-intellect", trustTier: "third-party-sandbox", ref: "x" },
    }),
  ).toEqual({
    provider: "prime-intellect",
    trustTier: "third-party-sandbox",
    label: "Prime Intellect",
  })
  expect(provisionedInfo({ harnesses: ["opencode"] })).toBeNull()
  expect(provisionedInfo({ provisioned: { provider: "evil" } })).toBeNull()
  expect(provisionedInfo(null)).toBeNull()
})
