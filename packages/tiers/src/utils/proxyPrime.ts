import type { RequestBudget } from "./deadline"

/** Answered by the egress proxy itself once authenticated (apps/api public-egress.ts); it never leaves the host. */
export const PROXY_PRIME_HOST = "proxy-prime.trawl.invalid"
const PRIME_TIMEOUT_MS = 5_000
const PRIME_ATTEMPTS = 2

interface PrimePage {
  on(event: "response", listener: (response: { status(): number }) => void): unknown
  goto(url: string, options: { waitUntil: "commit"; timeout: number }): Promise<unknown>
  close(): Promise<void>
}
interface PrimeContext {
  newPage(): Promise<PrimePage>
}

const primed = new WeakSet<object>()

/**
 * Fork: have a context answer the egress proxy's challenge before a navigation whose headers,
 * method or body are overridden.
 *
 * Firefox sends no Proxy-Authorization until it is challenged, then retries the same request with
 * it. `route.continue({ headers })` replaces that retry's headers and drops the credentials, so the
 * proxy challenges it again and every overridden navigation fails (NS_ERROR_PROXY_CONNECTION_REFUSED,
 * or `proxy-authentication-failed` with an upstream). Once the context has authenticated, Firefox
 * sends the credentials unprompted and there is no retry to override.
 *
 * A page of its own, so the target's page keeps an empty history. Only the proxy's 204 proves the
 * context authenticated: a prime that timed out is tried once more, on a new page, and a context
 * that never saw the 204 is not remembered as primed, so its next request tries again. Best effort:
 * a context that could not be primed fails as the navigation itself does.
 */
export async function primeEgressProxy(
  context: PrimeContext,
  options: { networkProxy?: unknown; headers?: Record<string, string>; method?: string; budget: RequestBudget },
): Promise<void> {
  const overridden = Object.keys(options.headers ?? {}).length > 0 || options.method === "POST"
  if (!options.networkProxy || !overridden || primed.has(context)) return
  const { budget } = options
  await budget.run(async () => {
    for (let attempt = 0; attempt < PRIME_ATTEMPTS; attempt++) {
      // A second try must leave the target's page time of its own.
      if (attempt > 0 && budget.remaining() <= 2 * PRIME_TIMEOUT_MS) return
      if (await prime(context, budget)) {
        primed.add(context)
        return
      }
    }
  })
}

async function prime(context: PrimeContext, budget: RequestBudget): Promise<boolean> {
  const page = await context.newPage()
  let authenticated = false
  try {
    page.on("response", (response) => {
      if (response.status() === 204) authenticated = true
    })
    // A 204 commits no document, so this navigation always rejects.
    await page
      .goto(`http://${PROXY_PRIME_HOST}/`, {
        waitUntil: "commit",
        timeout: Math.max(1, Math.min(budget.remaining(), PRIME_TIMEOUT_MS)),
      })
      .catch(() => {})
  } finally {
    await page.close().catch(() => {})
  }
  return authenticated
}
