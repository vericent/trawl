import { expect, test } from "bun:test"
import { RequestBudget } from "../src/utils/deadline"
import { PROXY_PRIME_HOST, primeEgressProxy } from "../src/utils/proxyPrime"

function fixture(goto: () => Promise<unknown> = async () => undefined) {
  const calls: string[] = []
  return {
    calls,
    context: {
      newPage: async () => ({
        goto: async (url: string) => {
          calls.push(url)
          return goto()
        },
        close: async () => void calls.push("closed"),
      }),
    },
  }
}

const networkProxy = async () => "http://trawl:token@127.0.0.1:1"
const once = [`http://${PROXY_PRIME_HOST}/`, "closed"]

test("a navigation with its own headers or a POST primes its context once, on a page it closes", async () => {
  for (const request of [{ headers: { Accept: "text/html" } }, { method: "POST" }]) {
    const { calls, context } = fixture()
    const budget = new RequestBudget(5_000)
    await primeEgressProxy(context, { networkProxy, ...request, budget })
    await primeEgressProxy(context, { networkProxy, ...request, budget })
    expect(calls).toEqual(once)
  }
})

test("nothing is primed without an override or without the egress proxy", async () => {
  const { calls, context } = fixture()
  const budget = new RequestBudget(5_000)
  await primeEgressProxy(context, { networkProxy, budget })
  await primeEgressProxy(context, { networkProxy, headers: {}, method: "GET", budget })
  await primeEgressProxy(context, { headers: { Accept: "text/html" }, budget })
  expect(calls).toEqual([])
})

test("the 204's rejected navigation is expected, and the page still closes", async () => {
  const { calls, context } = fixture(async () => {
    throw new Error("NS_BINDING_ABORTED")
  })
  await primeEgressProxy(context, { networkProxy, method: "POST", budget: new RequestBudget(5_000) })
  expect(calls).toEqual(once)
})
