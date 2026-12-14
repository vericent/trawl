import { describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { Elysia } from "elysia"
import { getDeps, initPool, shutdownPools } from "./deps"
import { stopServer } from "./lifecycle"
import { scrapeRoute } from "./routes/scrape"
import { sessionsRoute } from "./routes/sessions"
import { v1Route } from "./routes/v1"

const waitFor = async (ready: () => Promise<boolean>, timeoutMs = 60_000) => {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (await ready()) return
    await Bun.sleep(25)
  }
  throw new Error("Shutdown fixture did not reach the expected state")
}

const fixtureServer = (finish: Promise<void>, onReached: () => void) =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/slow") {
        onReached()
        await finish
      }
      return new Response(`<html><body>${"Owned shutdown fixture. ".repeat(30)}</body></html>`, {
        headers: { "content-type": "text/html" },
      })
    },
  })

const CASES = [
  { name: "HTTP scrape", signal: "SIGTERM", browser: false, session: false },
  { name: "browser scrape", signal: "SIGTERM", browser: true, session: false },
  { name: "named /v1 session", signal: "SIGINT", browser: true, session: true },
] as const

const requestFor = (session: boolean, browser: boolean, url: string) =>
  session
    ? { path: "/v1", body: { cmd: "request.get", session: "shutdown", url, maxTimeout: 20000 } }
    : { path: "/scrape", body: { url, maxTimeout: 20000, skipHttp: browser, maxTier: browser ? 3 : 1 } }

describe.skipIf(process.env.TRAWL_SHUTDOWN_TESTS !== "1")("API shutdown with real browser processes", () => {
  // Fork (R-1213-03): the fixture is on 127.0.0.1, which the shipped server's egress guard refuses,
  // so the drain is checked in process: the routes with unguarded deps, a real browser pool, and
  // index.ts's own shutdown sequence (lifecycle.ts: stopServer with the drain, then shutdownPools(0)).
  test.each(CASES)(
    "finishes $name while the server drains",
    async ({ browser, session }) => {
      const finish = Promise.withResolvers<void>()
      let reached = false
      const fixture = fixtureServer(finish.promise, () => {
        reached = true
      })
      await initPool({ poolSize: 1, headfulPoolSize: 0, publicOnlySessions: false })
      const app = new Elysia()
        .use(sessionsRoute(getDeps))
        .use(scrapeRoute(getDeps))
        .use(v1Route({ orchestratorDeps: getDeps }))
        .listen({ hostname: "127.0.0.1", port: 0 })
      const base = `http://127.0.0.1:${app.server?.port}`
      const send = async (path: string, body: unknown) => {
        const response = await fetch(base + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        return { status: response.status, body: await response.json() }
      }
      let stopping: Promise<void> | undefined
      try {
        if (session) expect((await send("/v1", { cmd: "sessions.create", session: "shutdown" })).status).toBe(200)
        const { path, body } = requestFor(session, browser, `http://127.0.0.1:${fixture.port}/slow`)
        const request = send(path, body).catch((error) => ({ status: 0, body: String(error) }))
        await waitFor(async () => reached, 20000)
        stopping = stopServer(app.server, 10000)
        // new connections are refused while the admitted request is drained
        await waitFor(async () => {
          try {
            await fetch(`${base}/v1`, { method: "POST", signal: AbortSignal.timeout(1000) })
            return false
          } catch {
            return true
          }
        }, 5000)
        finish.resolve()
        const result = await request
        await stopping
        expect(result.status).toBe(200)
        expect(session ? result.body.solution.response : result.body.html).toContain("Owned shutdown fixture.")
      } finally {
        finish.resolve()
        await (stopping ?? stopServer(app.server, 0))
        await shutdownPools(0)
        await fixture.stop(true)
      }
    },
    120000,
  )

  // The shipped server as its own process: it refuses the private fixture (never reaching it) and
  // still exits cleanly on the signal.
  test.each(CASES)(
    "the server refuses a private $name and exits 0 on $signal",
    async ({ signal, browser, session }) => {
      let reached = false
      const fixture = fixtureServer(Promise.resolve(), () => {
        reached = true
      })
      const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
      const port = reservation.port
      await reservation.stop(true)
      const proc = Bun.spawn([process.execPath, "run", fileURLToPath(new URL("./index.ts", import.meta.url))], {
        env: {
          ...process.env,
          PORT: String(port),
          SESSION_CACHE_DRIVER: "memory",
          REDIS_URL: "",
          METRICS_DB_PATH: ":memory:",
          BROWSER_POOL_SIZE: "1",
          BROWSER_HEADFUL_POOL_SIZE: "0",
          BROWSER_SHUTDOWN_DRAIN_MS: "10000",
          MITM_ENABLED: "false",
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const logs = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      const base = `http://127.0.0.1:${port}`
      const send = async (path: string, body: unknown) => {
        const response = await fetch(base + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        return { status: response.status, body: await response.json() }
      }
      try {
        await waitFor(async () => {
          try {
            return (await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })).ok
          } catch {
            if (proc.exitCode !== null) throw new Error((await logs).join("\n"))
            return false
          }
        })
        if (session) expect((await send("/v1", { cmd: "sessions.create", session: "shutdown" })).status).toBe(200)
        const { path, body } = requestFor(session, browser, `http://127.0.0.1:${fixture.port}/slow`)
        const result = await send(path, body)
        if (session) expect(result.body.status).not.toBe("ok")
        else expect(result.status).toBe(400)
        expect(JSON.stringify(result.body)).not.toContain("Owned shutdown fixture.")
        expect(reached).toBe(false)
        proc.kill(signal)
        await waitFor(async () => proc.exitCode !== null, 20000)
        expect(await proc.exited, (await logs).join("\n")).toBe(0)
      } finally {
        if (proc.exitCode === null) proc.kill("SIGKILL")
        await proc.exited
        await logs
        await fixture.stop(true)
      }
    },
    120000,
  )
})
