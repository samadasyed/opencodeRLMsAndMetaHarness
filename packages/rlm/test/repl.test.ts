/**
 * Integration tests for the JS REPL backend. These exercise the in-process
 * `vm`-based REPL without touching the network — we plug in a `mockClient`
 * for the sub-LLM so the loop runs deterministically.
 */

import { describe, expect, test } from "bun:test"
import { ReplEnv } from "../src/repl"
import { mockClient } from "../src/llm-client"

describe("ReplEnv", () => {
  test("exposes the context global", async () => {
    const env = new ReplEnv({
      context: "hello world",
      subClient: mockClient([]),
    })
    const result = await env.codeExecution("print(context)")
    expect(result.stdout.trim()).toBe("hello world")
  })

  test("supports persistent state across blocks", async () => {
    const env = new ReplEnv({
      context: null,
      subClient: mockClient([]),
    })
    await env.codeExecution("const tally = [1, 2, 3]; globalThis.tally = tally;")
    const result = await env.codeExecution("print(globalThis.tally.length)")
    expect(result.stdout.trim()).toBe("3")
  })

  test("captures stderr from thrown errors", async () => {
    const env = new ReplEnv({
      context: null,
      subClient: mockClient([]),
    })
    const result = await env.codeExecution("throw new Error('boom')")
    expect(result.stderr).toContain("boom")
  })

  test("sub_llm bounces through the supplied client", async () => {
    const client = mockClient(["sub-LM said yes"])
    const env = new ReplEnv({
      context: "anything",
      subClient: client,
    })
    const result = await env.codeExecution(
      "const reply = await sub_llm('does this work?'); print(reply);",
    )
    expect(result.stdout).toContain("sub-LM said yes")
  })

  test("getVariable reads top-level bindings", async () => {
    const env = new ReplEnv({ context: null, subClient: mockClient([]) })
    await env.codeExecution("globalThis.foo = 'bar';")
    expect(env.getVariable("foo")).toBe("bar")
  })

  test("reports new variable names", async () => {
    const env = new ReplEnv({ context: null, subClient: mockClient([]) })
    const result = await env.codeExecution("globalThis.alpha = 1; globalThis.beta = 2;")
    expect(result.newVars).toEqual(expect.arrayContaining(["alpha", "beta"]))
  })
})
