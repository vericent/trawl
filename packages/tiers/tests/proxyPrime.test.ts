import { expect, test } from "bun:test"
import { RequestBudget } from "../src/utils/deadline"
import { PROXY_PRIME_HOST, primeEgressProxy } from "../src/utils/proxyPrime"

// Each navigation is challenged, then answered with the next status given (204 once they run out);
// null: it times out unanswered.
function fixture(answers: (number | null)[] = [], fail?: Error) {
  const calls: string[] = []
  return {
    calls,
    context: {
      newPage: async () => {
        let respond: (response: { status(): number }) => void = () => {}
        return {
          on: (_event: "response", listener: typeof respond) => {
            respond = listener
          },
          goto: async (url: string) => {
            calls.push(url)
            respond({ status: () => 407 })
            const answer = answers.length ? answers.shift() : 204
            if (typeof answer === "number") respond({ status: () => answer })
            if (answer === null) throw new Error("Timeout 5000ms exceeded")
            if (fail) throw fail
          },
          close: async () => void calls.push("closed"),
        }
      },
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
  const { calls, context } = fixture([], new Error("NS_BINDING_ABORTED"))
  await primeEgressProxy(context, { networkProxy, method: "POST", budget: new RequestBudget(5_000) })
  expect(calls).toEqual(once)
})

test("a prime that times out is tried once more, on a new page", async () => {
  const { calls, context } = fixture([null])
  const budget = new RequestBudget(20_000)
  await primeEgressProxy(context, { networkProxy, method: "POST", budget })
  expect(calls).toEqual([...once, ...once])
  await primeEgressProxy(context, { networkProxy, method: "POST", budget })
  expect(calls).toEqual([...once, ...once])
})

test("a context that never authenticated is not remembered: its next request primes it again", async () => {
  const { calls, context } = fixture([null, 407])
  const budget = new RequestBudget(20_000)
  await primeEgressProxy(context, { networkProxy, method: "POST", budget })
  expect(calls).toEqual([...once, ...once])
  await primeEgressProxy(context, { networkProxy, method: "POST", budget })
  expect(calls).toEqual([...once, ...once, ...once])
})

test("no second try when it would leave the target's page no time", async () => {
  const { calls, context } = fixture([null])
  await primeEgressProxy(context, { networkProxy, method: "POST", budget: new RequestBudget(8_000) })
  expect(calls).toEqual(once)
})
