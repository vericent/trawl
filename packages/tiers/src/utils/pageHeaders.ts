/** Request headers that state a browser preference, so every request a page makes may carry them. */
const PAGE_WIDE = new Set(["accept-language"])

/**
 * Fork: split a caller's headers into those set on the page and those that need a route override.
 *
 * `route.continue({ headers })` makes Firefox resend the first request's whole header set, Host and
 * Cookie included, after a redirect to another host. The new host then sees the old host's name and
 * usually redirects again (NS_ERROR_REDIRECT_LOOP). Headers set on the page do not have that fault,
 * but they go to every host the page loads from, so only a preference is safe there: anything else
 * (a credential, an API key) stays on the override of the one URL it was meant for.
 *
 * A POST keeps all its headers on the override, which it needs for its method and body anyway.
 */
export function splitPageHeaders(
  headers: Record<string, string> | undefined,
  method: string | undefined,
): { pageHeaders: Record<string, string>; routeHeaders: Record<string, string> | undefined } {
  if (!headers || method === "POST") return { pageHeaders: {}, routeHeaders: headers }
  const pageHeaders: Record<string, string> = {}
  const routeHeaders: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (PAGE_WIDE.has(name.toLowerCase())) pageHeaders[name] = value
    else routeHeaders[name] = value
  }
  return { pageHeaders, routeHeaders }
}
