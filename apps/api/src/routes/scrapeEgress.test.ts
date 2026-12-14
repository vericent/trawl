import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import net, { type Socket } from "node:net"
import type { OrchestratorDeps } from "@trawl/tiers"
import { withPublicEgress } from "../deps"
import { PublicEgressProxy } from "../public-egress"
import { scrapeRoute } from "./scrape"

// /scrape's public-only egress at tier 1 (orgs#1800, review finding 4). Owned loopback fixtures only:
// the guard's lookup names public.example 1.1.1.1 and internal.example 10.0.0.5, and its connector
// takes the checked public address to the public fixture. Anything that reaches the private fixture
// (a loopback server standing in for Valkey, a control box or the metadata address) counts a hit.
let origin: ReturnType<typeof Bun.serve>
let privateOrigin: ReturnType<typeof Bun.serve>
let guard: PublicEgressProxy
let privateHits = 0
let browsers = 0
const connected: string[] = []

const tcp = (port: number): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1")
    socket.on("error", () => {})
    socket.once("error", reject).once("connect", () => resolve(socket))
  })

beforeAll(async () => {
  privateOrigin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      privateHits++
      return new Response("private: valkey, control box, metadata", { headers: { "content-type": "text/plain" } })
    },
  })
  const redirects: Record<string, string> = {
    "/to-loopback": `http://127.0.0.1:${privateOrigin.port}/secret`,
    "/to-vpc": `http://10.0.0.5:${privateOrigin.port}/`,
    "/to-metadata": "http://169.254.169.254/latest/meta-data/",
    "/to-mapped": `http://[::ffff:127.0.0.1]:${privateOrigin.port}/`,
    "/to-localhost": `http://localhost:${privateOrigin.port}/`,
    "/to-private-name": `http://internal.example:${privateOrigin.port}/`,
    "/to-private-name-https": "https://internal.example/",
    "/to-public": "/landing",
  }
  origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname
      const location = redirects[path]
      if (location) return new Response(null, { status: 302, headers: { location } })
      return new Response(`<html><body><h1>public ${path}</h1></body></html>`, {
        headers: { "content-type": "text/html" },
      })
    },
  })
  guard = new PublicEgressProxy({
    lookup: async (hostname) => [{ address: hostname === "internal.example" ? "10.0.0.5" : "1.1.1.1", family: 4 }],
    connect: async (address) => {
      connected.push(address)
      return tcp(Number(address === "1.1.1.1" ? origin.port : privateOrigin.port))
    },
  })
})

afterAll(async () => {
  await guard.close()
  await origin.stop(true)
  await privateOrigin.stop(true)
})

const fixtureDeps = (): OrchestratorDeps => ({
  acquireBrowser: async () => {
    browsers++
    throw new Error("no browser in this test")
  },
  releaseBrowser: () => {},
  loadSession: async () => undefined,
  saveSession: async () => {},
  invalidateSession: async () => {},
})

type Answer = {
  html?: string
  url?: string
  tier?: number
  statusCode?: number
  error?: string
  timings?: { tier: number; status: string; reason?: string }[]
}
const post = async (body: Record<string, unknown>) => {
  const res = await scrapeRoute(
    () => withPublicEgress(fixtureDeps(), guard),
    () => ({}),
    undefined,
    undefined,
    true,
  ).handle(
    new Request("http://localhost/scrape", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  )
  return { status: res.status, json: (await res.json()) as Answer }
}

describe("/scrape reaches public destinations only", () => {
  test("a public URL and its public redirect still come back, through the checked public address", async () => {
    connected.length = 0
    const { status, json } = await post({ url: "http://public.example/to-public", maxTier: 1 })
    expect(status, JSON.stringify(json)).toBe(200)
    expect(json.tier).toBe(1)
    expect(json.statusCode).toBe(200)
    expect(json.url).toBe("http://public.example/landing")
    expect(json.html).toContain("public /landing")
    expect(connected.length).toBeGreaterThan(0)
    expect(connected.every((address) => address === "1.1.1.1")).toBe(true)
  })

  for (const path of ["/to-loopback", "/to-vpc", "/to-metadata", "/to-mapped", "/to-localhost"]) {
    test(`tier 1: a redirect to a private literal (${path}) is refused, and no other tier is tried`, async () => {
      privateHits = 0
      browsers = 0
      const { status, json } = await post({ url: `http://public.example${path}` })
      expect(status, JSON.stringify(json)).toBe(500)
      expect(json.html).toBeUndefined()
      expect(json.error).toStartWith("egress-refused")
      expect(json.timings).toEqual([expect.objectContaining({ tier: 1, status: "error", reason: "egress-refused" })])
      expect(privateHits).toBe(0)
      expect(browsers).toBe(0)
    })
  }

  test("tier 1: a redirect to a name that resolves to a private address is refused at connect (HTTP and HTTPS)", async () => {
    for (const path of ["/to-private-name", "/to-private-name-https"]) {
      privateHits = 0
      browsers = 0
      connected.length = 0
      const { status, json } = await post({ url: `http://public.example${path}` })
      expect(status, `${path} ${JSON.stringify(json)}`).toBe(500)
      expect(json.error).toStartWith("egress-refused")
      expect(json.timings?.at(-1)).toEqual(expect.objectContaining({ tier: 1, reason: "egress-refused" }))
      expect(privateHits).toBe(0)
      expect(browsers).toBe(0)
      expect(connected).not.toContain("10.0.0.5")
    }
  })

  test("a private URL asked directly is the caller's error, before any tier", async () => {
    for (const url of [
      `http://127.0.0.1:${privateOrigin.port}/`,
      "http://10.0.0.5:6379/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:8771/",
    ]) {
      privateHits = 0
      const { status, json } = await post({ url })
      expect(status, url).toBe(400)
      expect(json.error).toBe("url must not target a private or local network")
      expect(privateHits).toBe(0)
    }
  })

  test("a request's own proxy is only the upstream: the redirect is still refused", async () => {
    privateHits = 0
    const { status, json } = await post({
      url: "http://public.example/to-loopback",
      maxTier: 1,
      proxy: "http://upstream.example:3128",
    })
    expect(status, JSON.stringify(json)).toBe(500)
    expect(json.error).toStartWith("egress-refused")
    expect(privateHits).toBe(0)
  })
})
