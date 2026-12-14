const PROXY_TRANSPORT_FAILURE =
  /proxy|tunnel|connect(?:ion)? (?:refused|reset|closed|failed|timed out)|tls|ssl|certificate|unexpected eof|socket hang up|ECONN(?:REFUSED|RESET)|EPROTO|NS_ERROR_[A-Z_]*PROXY/i

export function hasProxyStatusError(headers: Record<string, string>): boolean {
  const value = headers["proxy-status"]
  return value !== undefined && /(?:^|[;,]\s*)error\s*=/i.test(value)
}

// Fork: a hop the public egress proxy (apps/api public-egress.ts; /scrape's and MCP's network) refused
// because its destination is a private, local or otherwise non-public address. Not a page and not a
// site that is down: the scrape stops there (orchestrator), whatever tiers are left.
export const EGRESS_REFUSED = "egress-refused"
export const EGRESS_REFUSED_MESSAGE =
  "egress-refused: the URL or one of its redirects leads to a private, local or other non-public address"

// The egress proxy's refusal of a plain-HTTP hop: 403 and RFC 9209's destination_ip_prohibited.
export function isEgressRefusalResponse(status: number, headers: Record<string, string>): boolean {
  return (
    status === 403 &&
    /^\s*trawl-public\s*;(?:.*[;,])?\s*error\s*=\s*destination_ip_prohibited\b/i.test(headers["proxy-status"] ?? "")
  )
}

// Its refusal of a CONNECT (an HTTPS hop): Bun names the status and phrase, Firefox maps a 403 to
// NS_ERROR_PROXY_FORBIDDEN. Only asked of a request that went through the egress proxy, whose
// upstream failures are 502s, so a 403 there is the proxy's own refusal.
export function isEgressRefusalError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /Proxy refused to open a tunnel: 403 Destination IP Prohibited|NS_ERROR_PROXY_FORBIDDEN/i.test(message)
}

// A browser's main document under the egress proxy (capture.networkProxy): the proxy's refusal, which
// loads as a page, is never content.
export function egressRefused(
  capture: { networkProxy?: unknown },
  mainResponse: { status: number; headers: Record<string, string> },
): typeof EGRESS_REFUSED | undefined {
  return capture.networkProxy && isEgressRefusalResponse(mainResponse.status, mainResponse.headers)
    ? EGRESS_REFUSED
    : undefined
}

export function proxyResponseFailure(
  status: number,
  headers: Record<string, string>,
): typeof EGRESS_REFUSED | "proxy-authentication-failed" | "proxy-connection-failed" | undefined {
  if (isEgressRefusalResponse(status, headers)) return EGRESS_REFUSED
  if (status === 407) return "proxy-authentication-failed"
  if (hasProxyStatusError(headers)) return "proxy-connection-failed"
  // Squid (Oxylabs' and most forward proxies) marks the error pages it writes itself with
  // X-Squid-Error (ERR_CONNECT_FAIL, ERR_DNS_FAIL, ...) and sends no Proxy-Status: without this a
  // proxy that couldn't reach the host reads as the site answering 503. Only asked of answers that
  // came through a proxy, so a site's own Squid in front of it isn't taken for ours.
  if (/^ERR_/i.test(headers["x-squid-error"] ?? "")) return "proxy-connection-failed"
  return undefined
}

export function normalizeProxyError(err: unknown): "proxy-authentication-failed" | "proxy-connection-failed" {
  const message = err instanceof Error ? err.message : String(err)
  // `proxy[ _]` also matches Firefox's NS_ERROR_PROXY_AUTHENTICATION_FAILED.
  return /407|proxy[ _]authentication|proxy authorization required/i.test(message)
    ? "proxy-authentication-failed"
    : "proxy-connection-failed"
}

export function isProxyTransportFailure(err: unknown): boolean {
  return err instanceof Error && PROXY_TRANSPORT_FAILURE.test(err.message)
}

/** The result for a navigation the proxy refused to authenticate (see `MainDocumentResponseTracker.proxyRefused`). */
export function proxyAuthenticationFailure<T extends 2 | 3 | 4>(
  tier: T,
  start: number,
): { tier: T; status: "error"; durationMs: number; reason: "proxy-authentication-failed" } {
  return { tier, status: "error", durationMs: Date.now() - start, reason: "proxy-authentication-failed" }
}
