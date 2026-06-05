/**
 * Tests for the deterministic demo clients. These guard the behavior the
 * demo relies on: the heuristic root drives a peek→grep→recurse→FINAL_VAR
 * trajectory, and the heuristic sub extracts a number. We run the full RLM
 * loop end-to-end against a real (in-process) REPL.
 */

import { describe, expect, test } from "bun:test"
import { RLM } from "../src/rlm"
import { heuristicNeedleRootClient, heuristicExtractionSubClient } from "../src/demo-client"

describe("demo clients", () => {
  test("sub client extracts the first long number", async () => {
    const sub = heuristicExtractionSubClient()
    expect(await sub.completion("The magic number is 8675309 ok")).toBe("8675309")
    expect(await sub.completion("no digits here")).toBe("no number found")
  })

  test("end-to-end needle solve over a synthetic haystack", async () => {
    const answer = "4242421"
    const lines: string[] = []
    for (let i = 0; i < 5_000; i++) lines.push("blah random text data sample")
    lines[2_500] = `The magic number is ${answer}`
    const context = lines.join("\n")

    const rlm = new RLM({
      rootClient: heuristicNeedleRootClient(),
      subClient: heuristicExtractionSubClient(),
      maxIterations: 8,
    })
    const result = await rlm.completion(context, "What is the magic number?")
    expect(result.answer).toBe(answer)
    expect(result.subCalls).toBe(1)
  })
})
