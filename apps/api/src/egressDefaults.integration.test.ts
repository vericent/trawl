// Fork (R-1213-03): the routes as the server wires them, with a real browser pool, against a fixture
// on 127.0.0.1. Nothing may reach it: /scrape, /v1 (with or without a session) and a session's own
// scrape are refused, every session is public-only, and publicOnly false is a 400. The other
// integration suites take unguarded deps so their 127.0.0.1 fixtures can be reached; this one checks
// the guard they step around.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Elysia } from "elysia"
import { initPool, shutdownPools } from "./deps"
import { scrapeRoute } from "./routes/scrape"
import { sessionsRoute } from "./routes/sessions"
import { v1Route } from "./routes/v1"

const createApi = () => new Elysia().use(sessionsRoute()).use(scrapeRoute()).use(v1Route()).listen(0)

describe.skipIf(process.env.TRAWL_EGRESS_DEFAULT_TESTS !== "1")("egress guard in production wiring", () => {
  let fixture: ReturnType<typeof Bun.serve>
  let api: ReturnType<typeof createApi>
  let hits = 0
  const url = (path: string) => `http://127.0.0.1:${fixture.port}${path}`
  const send = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${api.server?.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }

  beforeAll(async () => {
    fixture = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits++
        return new Response(`<html><body>${"Owned private fixture. ".repeat(30)}</body></html>`, {
          headers: { "content-type": "text/html" },
        })
      },
    })
    await initPool({ poolSize: 1, headfulPoolSize: 0 })
    api = createApi()
  }, 120000)

  afterAll(async () => {
    await api?.stop(true)
    try {
      await shutdownPools()
    } finally {
      await fixture?.stop(true)
    }
  }, 60000)

  test("/scrape refuses a private address at tier 1 and in the browser", async () => {
    for (const body of [
      { url: url("/a"), maxTier: 1, maxTimeout: 15000 },
      { url: url("/b"), skipHttp: true, maxTier: 3, maxTimeout: 15000 },
    ]) {
      const res = await send("/scrape", body)
      expect(res.status).toBe(400)
      expect(JSON.stringify(res.body)).not.toContain("Owned private fixture")
    }
    expect(hits).toBe(0)
  }, 60000)

  test("/v1 refuses a private address, with and without a session", async () => {
    const plain = await send("/v1", { cmd: "request.get", url: url("/c"), maxTimeout: 15000 })
    expect(plain.body.status).not.toBe("ok")
    expect(JSON.stringify(plain.body)).not.toContain("Owned private fixture")

    expect((await send("/v1", { cmd: "sessions.create", session: "v1-guarded" })).body.status).toBe("ok")
    try {
      const viaSession = await send("/v1", {
        cmd: "request.get",
        session: "v1-guarded",
        url: url("/d"),
        maxTimeout: 15000,
      })
      expect(viaSession.body.status).not.toBe("ok")
      expect(JSON.stringify(viaSession.body)).not.toContain("Owned private fixture")
    } finally {
      await send("/v1", { cmd: "sessions.destroy", session: "v1-guarded" })
    }
    expect(hits).toBe(0)
  }, 60000)

  test("every session is public-only, and its scrape is refused", async () => {
    const made = await send("/sessions", { id: "guarded", keepPage: true })
    expect(made.status).toBe(201)
    expect(made.body.publicOnly).toBe(true)
    try {
      const res = await send("/sessions/guarded/scrape", { url: url("/e"), maxTimeout: 15000 })
      expect(res.status).not.toBe(200)
      expect(JSON.stringify(res.body)).not.toContain("Owned private fixture")
    } finally {
      await fetch(`http://127.0.0.1:${api.server?.port}/sessions/guarded`, { method: "DELETE" })
    }
    expect((await send("/sessions", { id: "private", publicOnly: false })).status).toBe(400)
    expect(hits).toBe(0)
  }, 60000)
})
