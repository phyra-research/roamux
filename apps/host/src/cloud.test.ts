import { describe, expect, test } from "bun:test"
import { mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CloudRecords, buildProvisioners, parseFlags } from "./cloud.js"

describe("roamux cloud", () => {
  test("parseFlags handles --k v, --k=v and booleans", () => {
    const { positional, flags } = parseFlags([
      "up",
      "--repo",
      "https://github.com/a/b",
      "--provider=sail",
      "--accept-third-party",
    ])
    expect(positional).toEqual(["up"])
    expect(flags.get("repo")).toBe("https://github.com/a/b")
    expect(flags.get("provider")).toBe("sail")
    expect(flags.get("accept-third-party")).toBe("true")
  })

  test("records hold the host credential at mode 0600", () => {
    const path = join(mkdtempSync(join(tmpdir(), "roamux-cloud-")), "cloud-hosts.json")
    const recs = new CloudRecords(path)
    const rec = {
      provider: "local" as const,
      ref: "",
      name: "x",
      apiUrl: "http://localhost:3000",
      hostId: "h1",
      userId: "u1",
      hostSecret: "s".repeat(32),
      createdAt: "2026-12-01",
    }
    recs.upsert(rec)
    recs.upsert({ ...rec, ref: "local-h1" })
    expect(recs.all()).toEqual([{ ...rec, ref: "local-h1" }])
    expect(statSync(path).mode & 0o777).toBe(0o600)
    recs.remove("h1")
    expect(recs.all()).toEqual([])
  })

  test("cloud providers are disabled unless configured; local always available", () => {
    const saved = { p: process.env.PRIME_API_KEY, s: process.env.SAIL_API_KEY }
    Reflect.deleteProperty(process.env, "PRIME_API_KEY")
    Reflect.deleteProperty(process.env, "SAIL_API_KEY")
    const p = buildProvisioners(mkdtempSync(join(tmpdir(), "roamux-cloud-")))
    expect(p.local.isConfigured()).toBe(true)
    expect(p["prime-intellect"].isConfigured()).toBe(false)
    expect(p.sail.isConfigured()).toBe(false)
    expect(p.sail.trustTier).toBe("third-party-sandbox")
    if (saved.p !== undefined) process.env.PRIME_API_KEY = saved.p
    if (saved.s !== undefined) process.env.SAIL_API_KEY = saved.s
  })
})
