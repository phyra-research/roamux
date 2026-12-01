import { describe, expect, test } from "bun:test"
import { isLocalDev, resolveAppUrl } from "./config"
import { buildCsp, classifyNavigation } from "./policy"

const APP = "https://remote.phyra.ai"

describe("classifyNavigation", () => {
  test("app origin stays in the window", () => {
    expect(classifyNavigation(`${APP}/host/abc`, APP)).toBe("app")
    expect(classifyNavigation("http://localhost:3000/login", "http://localhost:3000")).toBe("app")
  })

  test("OAuth hops stay in the window", () => {
    expect(classifyNavigation("https://xyz.supabase.co/auth/v1/authorize?x=1", APP)).toBe("auth")
    expect(classifyNavigation("https://github.com/login/oauth/authorize?c=1", APP)).toBe("auth")
    expect(classifyNavigation("https://github.com/login", APP)).toBe("auth")
    expect(classifyNavigation("https://github.com/sessions/two-factor/app", APP)).toBe("auth")
  })

  test("other links go to the system browser", () => {
    expect(classifyNavigation("https://github.com/phyra-research/roamux", APP)).toBe("external")
    expect(classifyNavigation("https://github.com/loginfoo", APP)).toBe("external")
    expect(classifyNavigation("https://phyra.ai", APP)).toBe("external")
    expect(classifyNavigation("mailto:a@b.c", APP)).toBe("external")
    // A lookalike of the app origin is not the app.
    expect(classifyNavigation("https://remote.phyra.ai.evil.com/", APP)).toBe("external")
    // http (not https) supabase is not an auth hop.
    expect(classifyNavigation("http://xyz.supabase.co/auth", APP)).toBe("external")
  })

  test("dangerous or unparseable URLs are blocked", () => {
    expect(classifyNavigation("file:///etc/passwd", APP)).toBe("block")
    expect(classifyNavigation("javascript:alert(1)", APP)).toBe("block")
    expect(classifyNavigation("not a url", APP)).toBe("block")
  })
})

describe("buildCsp", () => {
  test("prod policy is strict", () => {
    const csp = buildCsp({ dev: false })
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("https://cdn.ably.com")
    expect(csp).not.toContain("unsafe-eval")
    expect(csp).not.toContain("localhost")
  })

  test("dev policy allows local dev server needs", () => {
    const csp = buildCsp({ dev: true })
    expect(csp).toContain("'unsafe-eval'")
    expect(csp).toContain("ws://localhost:*")
  })
})

describe("resolveAppUrl", () => {
  test("defaults to production", () => {
    expect(resolveAppUrl({}).origin).toBe(APP)
  })

  test("accepts https or local http", () => {
    expect(resolveAppUrl({ ROAMUX_DESKTOP_URL: "http://localhost:3000" }).origin).toBe(
      "http://localhost:3000",
    )
    expect(isLocalDev(resolveAppUrl({ ROAMUX_DESKTOP_URL: "http://127.0.0.1:3000" }))).toBe(true)
    expect(isLocalDev(resolveAppUrl({}))).toBe(false)
  })

  test("rejects remote http and junk", () => {
    expect(() => resolveAppUrl({ ROAMUX_DESKTOP_URL: "http://example.com" })).toThrow()
    expect(() => resolveAppUrl({ ROAMUX_DESKTOP_URL: "file:///tmp/x" })).toThrow()
    expect(() => resolveAppUrl({ ROAMUX_DESKTOP_URL: "nope" })).toThrow()
  })
})
