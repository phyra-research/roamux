import { ProvisionerError } from "./types.js"

/**
 * Shared JSON-over-HTTP helper for provider clients. Errors carry the method,
 * path and status only, NEVER a request or response body (bodies can contain
 * the host credential). 404 → `notFound`; 408/429/5xx and network errors →
 * `retryable`, which drives `teardownWithRetry`.
 */
export type HttpClientOptions = {
  provider: string
  baseUrl: string
  headers: Record<string, string>
  fetch?: typeof fetch
}

export class ProviderHttp {
  private readonly fetch: typeof fetch
  constructor(private readonly opts: HttpClientOptions) {
    this.fetch = opts.fetch ?? fetch
  }

  async request(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const where = `${this.opts.provider} ${method} ${path.split("?")[0]}`
    let res: Response
    try {
      res = await this.fetch(`${this.opts.baseUrl.replace(/\/$/, "")}${path}`, {
        method,
        headers: {
          ...this.opts.headers,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...extraHeaders,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
      })
    } catch (err) {
      throw new ProvisionerError(`${where}: network error (${(err as Error).name})`, {
        retryable: true,
      })
    }
    if (res.ok) return res
    throw new ProvisionerError(`${where}: HTTP ${res.status}`, {
      status: res.status,
      notFound: res.status === 404,
      retryable: res.status === 408 || res.status === 429 || res.status >= 500,
    })
  }

  async json(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
    const res = await this.request(method, path, body, headers)
    return res.status === 204 ? null : ((await res.json()) as unknown)
  }
}

/** Run `fn`, treating a 404 as "already gone" (idempotent teardown). */
export async function ignoreNotFound(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    if (err instanceof ProvisionerError && err.notFound) return
    throw err
  }
}
