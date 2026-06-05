/**
 * End-to-end test of the RLM main loop using a scripted mock client. We don't
 * hit the network — instead we hand-write the model's "responses" and verify
 * that the loop executes the right code blocks, captures their output, and
 * stops on the FINAL marker.
 */

import { describe, expect, test } from "bun:test"
import { RLM } from "../src/rlm"
import { mockClient } from "../src/llm-client"

describe("RLM main loop", () => {
  test("FINAL marker terminates the loop", async () => {
    const root = mockClient([
      "```repl\nprint(context.length)\n```",
      "FINAL(42)",
    ])
    const rlm = new RLM({ rootClient: root, maxIterations: 5 })
    const result = await rlm.completion("hello world", "How long is the context?")
    expect(result.answer).toBe("42")
    expect(result.iterations).toBeLessThanOrEqual(2)
  })

  test("FINAL_VAR resolves through the REPL", async () => {
    const root = mockClient([
      "```repl\nglobalThis.summary = 'recursive summary';\n```",
      "FINAL_VAR(summary)",
    ])
    const rlm = new RLM({ rootClient: root, maxIterations: 5 })
    const result = await rlm.completion("anything", "Summarize.")
    expect(result.answer).toBe("recursive summary")
  })

  test("sub_llm calls go through the sub client", async () => {
    const sub = mockClient(["the magic number is 7"])
    const root = mockClient([
      "```repl\nconst r = await sub_llm('chunk?'); globalThis.r = r; print(r);\n```",
      "FINAL_VAR(r)",
    ])
    const rlm = new RLM({ rootClient: root, subClient: sub, maxIterations: 5 })
    const result = await rlm.completion("haystack", "Find the magic number.")
    expect(result.answer).toContain("magic number is 7")
    expect(result.subCalls).toBe(1)
  })

  test("falls back to synthesis when max iterations are exhausted", async () => {
    // The model never emits FINAL, so we should hit the synthesis branch.
    const root = mockClient(
      ["Looking...", "Still thinking...", "Almost there..."],
      "Synthesized final answer",
    )
    const rlm = new RLM({ rootClient: root, maxIterations: 3 })
    const result = await rlm.completion("ctx", "q")
    expect(result.answer).toContain("Synthesized")
  })
})
