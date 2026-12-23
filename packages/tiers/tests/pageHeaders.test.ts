import { describe, expect, test } from "bun:test"
import type { BrowserHandle } from "@trawl/browser"
import { runTier2 } from "../src/tiers/2"
import { runTier3 } from "../src/tiers/3"
import { splitPageHeaders } from "../src/utils/pageHeaders"

describe("splitPageHeaders", () => {
  test("a GET's language goes on the page, whatever its case; every other header on the route", () => {
    expect(splitPageHeaders({ "accept-LANGUAGE": "fr-FR", Authorization: "Bearer x", "X-Key": "1" }, "GET")).toEqual({
      pageHeaders: { "accept-LANGUAGE": "fr-FR" },
      routeHeaders: { Authorization: "Bearer x", "X-Key": "1" },
    })
  })

  test("a POST keeps all its headers on the route", () => {
    const headers = { "Accept-Language": "fr-FR", "Content-Type": "application/json" }
    expect(splitPageHeaders(headers, "POST")).toEqual({ pageHeaders: {}, routeHeaders: headers })
  })

  test("no headers, nothing to set", () => {
    expect(splitPageHeaders(undefined, "GET")).toEqual({ pageHeaders: {}, routeHeaders: undefined })
  })
})

function recordingHandle() {
  const pageWide: Record<string, string>[] = []
  const routes: string[] = []
  const html = `<html><body><p>${"The page's own words. ".repeat(40)}</p></body></html>`
  const page = {
    route: async (url: unknown) => {
      if (typeof url === "string") routes.push(url)
    },
    unroute: async () => {},
    addInitScript: async () => ({ dispose: async () => {} }),
    on: () => {},
    off: () => {},
    mainFrame: () => page,
    setExtraHTTPHeaders: async (headers: Record<string, string>) => void pageWide.push(headers),
    goto: async () => undefined,
    evaluate: async () => ({ url: URL_, baseUrl: URL_, documentUrl: URL_, contents: [] }),
    content: async () => html,
    title: async () => "",
    url: () => URL_,
    frames: () => [],
    waitForLoadState: async () => {},
    close: async () => {},
    context: () => context,
  }
  const context = {
    addInitScript: async () => {},
    addCookies: async () => {},
    clearCookies: async () => {},
    cookies: async () => [],
    close: async () => {},
    newPage: async () => page,
  }
  const handle = {
    id: 1,
    lease: 1,
    headful: false,
    context: context as unknown as BrowserHandle["context"],
    browser: { newContext: async () => context } as unknown as BrowserHandle["browser"],
    fingerprint: { userAgent: "test", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
  } satisfies BrowserHandle
  return { handle, page, context, pageWide, routes }
}

const URL_ = "https://target.example/"
const LANGUAGE = { "Accept-Language": "fr-FR" }

describe("a caller's headers in the browser tiers", () => {
  test("tier 3 sets a language on the page and installs no route for it", async () => {
    const { handle, pageWide, routes } = recordingHandle()
    await runTier3(URL_, handle, 1_500, undefined, LANGUAGE)
    expect(pageWide).toEqual([LANGUAGE])
    expect(routes).toEqual([])
  })

  test("tier 3 never puts a credential on the page", async () => {
    const { handle, pageWide, routes } = recordingHandle()
    await runTier3(URL_, handle, 1_500, undefined, { ...LANGUAGE, Authorization: "Bearer x" })
    expect(pageWide).toEqual([LANGUAGE])
    expect(routes).toEqual([URL_])
  })

  test("a kept session page loses the language when its request ends", async () => {
    const { handle, page, context, pageWide } = recordingHandle()
    await runTier3(URL_, handle, 1_500, undefined, LANGUAGE, undefined, undefined, undefined, undefined, {
      sessionContext: context as never,
      sessionPage: page as never,
    })
    expect(pageWide).toEqual([LANGUAGE, {}])
  })

  test("tier 2 keeps the session's User-Agent beside the language", async () => {
    const { handle, pageWide, routes } = recordingHandle()
    await runTier2(URL_, handle, { cookies: [], userAgent: "session-agent", savedAt: 1 }, 1_500, LANGUAGE)
    expect(pageWide).toEqual([{ ...LANGUAGE, "User-Agent": "session-agent" }])
    expect(routes).toEqual([])
  })
})
