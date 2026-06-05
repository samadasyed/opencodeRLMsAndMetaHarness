/**
 * Needle-in-a-haystack example, ported from the reference RLM-minimal `main.py`.
 *
 * Generates ~1M lines of random words with a magic number planted somewhere
 * in the middle, then asks the RLM to find it. This is the classic
 * smoke-test that demonstrates that a smaller sub-LM driven by a recursive
 * loop can solve long-context retrieval that overwhelms a single call.
 *
 * Run:
 *   OPENAI_API_KEY=... bun run packages/rlm/examples/niah.ts
 */

import { RLM, openaiClient } from "../src/index"

function generateMassiveContext(numLines: number, answer: string): string {
  const words = ["blah", "random", "text", "data", "content", "information", "sample"]
  const lines: string[] = new Array(numLines)
  for (let i = 0; i < numLines; i++) {
    const n = 3 + Math.floor(Math.random() * 6)
    const parts: string[] = new Array(n)
    for (let j = 0; j < n; j++) parts[j] = words[Math.floor(Math.random() * words.length)] as string
    lines[i] = parts.join(" ")
  }
  const magicPosition = Math.floor(numLines * 0.4 + Math.random() * numLines * 0.2)
  lines[magicPosition] = `The magic number is ${answer}`
  return lines.join("\n")
}

async function main() {
  const numLines = Number(process.env.NIAH_LINES ?? 100_000)
  const answer = String(Math.floor(1_000_000 + Math.random() * 9_000_000))
  console.log(`Building haystack with ${numLines} lines, planting magic number ${answer}…`)
  const context = generateMassiveContext(numLines, answer)
  console.log(`Context is ${context.length} chars / ${(context.length / 1e6).toFixed(2)}M chars`)

  const rootClient = await openaiClient(process.env.RLM_ROOT_MODEL ?? "gpt-4o-mini")
  const subClient = await openaiClient(process.env.RLM_SUB_MODEL ?? "gpt-4o-mini")

  const rlm = new RLM({
    rootClient,
    subClient,
    maxIterations: 15,
    trace: {
      onIterationStart(iter) {
        process.stderr.write(`[niah] iteration ${iter}\n`)
      },
      onReplBlock(iter, _code, result) {
        process.stderr.write(
          `[niah] repl ${iter}: ${result.executionTimeMs.toFixed(0)}ms, ${result.newVars.length} new vars\n`,
        )
      },
      onSubLLMCall(iter) {
        process.stderr.write(`[niah] sub-LM call at iteration ${iter}\n`)
      },
    },
  })

  const result = await rlm.completion(context, "I'm looking for a magic number. What is it?")
  console.log(`Result: ${result.answer}`)
  console.log(`Expected: ${answer}`)
  console.log(`Iterations: ${result.iterations}, root calls: ${result.rootCalls}, sub calls: ${result.subCalls}`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err)
  process.exit(1)
})
