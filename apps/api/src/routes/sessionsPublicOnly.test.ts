// Fork (R-1213-03): with publicOnlyAlways (deps.ts sets it), every session is public-only, however
// it was made (POST /sessions, /v1's sessions.create, a scrape's sessionId), so its browser's every
// connection (scrape, eval, click, type, solveCaptchas) goes through the public egress proxy.
import { afterEach, expect, test } from "bun:test"
import { FINGERPRINT } from "@trawl/browser"
import { BrowserSessions } from "@trawl/tiers"

const EGRESS = "http://trawl:token@127.0.0.1:1"
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()))
})

function manager(options: { publicOnlyAlways?: boolean; networkProxy?: boolean } = {}) {
  // each context's proxy, as the session manager opened it
  const proxies: (string | undefined)[] = []
  const browser = {
    newContext: async (opts: { proxy?: { server?: string } | string } = {}) => {
      const proxy = opts.proxy
      proxies.push(typeof proxy === "string" ? proxy : proxy?.server)
      return {
        addInitScript: async () => {},
        close: async () => {},
        pages: () => [],
        newPage: async () => ({ isClosed: () => false, close: async () => {}, frames: () => [] }),
        cookies: async () => [],
        once: () => {},
      }
    },
  }
  const sessions = new BrowserSessions({
    acquireBrowser: async () => ({ id: 0, lease: 1, headful: false, fingerprint: FINGERPRINT, context: {}, browser }),
    releaseBrowser: () => {},
    maxSessions: 4,
    publicOnlyAlways: options.publicOnlyAlways ?? true,
    networkProxy: options.networkProxy === false ? undefined : async () => EGRESS,
  } as unknown as ConstructorParameters<typeof BrowserSessions>[0])
  cleanup.push(() => sessions.shutdown())
  return { sessions, proxies }
}

test("a session made without publicOnly is public-only, its browser behind the egress proxy", async () => {
  const { sessions, proxies } = manager()
  expect(await sessions.create({ id: "plain" })).toMatchObject({ id: "plain", publicOnly: true })
  // /v1's sessions.create passes only an id and a proxy, and reuses
  expect(await sessions.create({ id: "flare", proxy: "http://proxy.example:8080" }, true)).toMatchObject({
    publicOnly: true,
  })
  expect(proxies.length).toBe(2)
  for (const proxy of proxies) expect(proxy).toContain("127.0.0.1:1")
})

test("publicOnly false is refused, not ignored", async () => {
  const { sessions } = manager()
  await expect(sessions.create({ id: "private", publicOnly: false })).rejects.toMatchObject({ statusCode: 400 })
})

test("without the egress proxy no session can be made", async () => {
  const { sessions } = manager({ networkProxy: false })
  await expect(sessions.create({ id: "none" })).rejects.toMatchObject({ statusCode: 503 })
})

test("without publicOnlyAlways, upstream's rule stands", async () => {
  const { sessions, proxies } = manager({ publicOnlyAlways: false })
  const info = await sessions.create({ id: "upstream" })
  expect(info.publicOnly).toBeUndefined()
  expect(proxies[0] ?? "").not.toContain("127.0.0.1:1")
})
