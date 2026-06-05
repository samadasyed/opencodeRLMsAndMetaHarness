#!/usr/bin/env bun
/**
 * RLM demo — needle in a haystack.
 *
 * Builds a large text corpus (~100k lines of random words) with a single
 * "magic number" planted in the middle, then asks the RLM to find it.
 *
 * The whole point: that corpus is FAR too big to drop into a single model
 * prompt, but the RLM never tries to. The root model works in a REPL —
 * peeking, grepping, and making a recursive sub-LM call — and returns only
 * the final number. You watch each step happen live.
 *
 * Offline by default: uses deterministic heuristic clients so it runs with
 * NO API key. Set OPENAI_API_KEY (and optionally RLM_ROOT_MODEL /
 * RLM_SUB_MODEL) to run the identical loop against real models instead.
 *
 *   bun run demo/rlm.ts                 # offline, deterministic
 *   OPENAI_API_KEY=… bun run demo/rlm.ts   # live models
 */

import {
  RLM,
  heuristicNeedleRootClient,
  heuristicExtractionSubClient,
  openaiClient,
  type LLMClient,
} from "../packages/rlm/src/index"

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
}

function buildHaystack(numLines: number, answer: string): string {
  const words = ["blah", "random", "text", "data", "content", "information", "sample", "lorem", "ipsum"]
  const lines: string[] = new Array(numLines)
  for (let i = 0; i < numLines; i++) {
    const n = 3 + Math.floor(Math.random() * 6)
    const parts: string[] = new Array(n)
    for (let j = 0; j < n; j++) parts[j] = words[Math.floor(Math.random() * words.length)] as string
    lines[i] = parts.join(" ")
  }
  const pos = Math.floor(numLines * 0.4 + Math.random() * numLines * 0.2)
  lines[pos] = `The magic number is ${answer}`
  return lines.join("\n")
}

async function resolveClients(): Promise<{ root: LLMClient; sub: LLMClient; live: boolean }> {
  if (process.env.OPENAI_API_KEY) {
    const root = await openaiClient(process.env.RLM_ROOT_MODEL ?? "gpt-4o-mini")
    const sub = await openaiClient(process.env.RLM_SUB_MODEL ?? "gpt-4o-mini")
    return { root, sub, live: true }
  }
  return { root: heuristicNeedleRootClient(), sub: heuristicExtractionSubClient(), live: false }
}

async function main() {
  const numLines = Number(process.env.RLM_LINES ?? 100_000)
  const answer = String(Math.floor(1_000_000 + Math.random() * 9_000_000))

  console.log(c.bold("\n=== RLM demo: needle in a haystack ===\n"))
  process.stdout.write(c.dim(`Building haystack: ${numLines.toLocaleString()} lines… `))
  const context = buildHaystack(numLines, answer)
  console.log(
    c.dim(
      `done (${(context.length / 1e6).toFixed(2)}M chars, ~${Math.round(context.length / 4 / 1000)}k tokens).`,
    ),
  )
  console.log(c.dim(`Planted magic number: ${c.yellow(answer)} (the model does NOT get told where).`))

  const { root, sub, live } = await resolveClients()
  console.log(
    `Mode: ${live ? c.green("LIVE models") : c.cyan("offline deterministic")}` +
      c.dim(`  root=${root.id}  sub=${sub.id}\n`),
  )

  const rlm = new RLM({
    rootClient: root,
    subClient: sub,
    maxIterations: 8,
    trace: {
      onIterationStart(i) {
        console.log(c.bold(`— iteration ${i} —`))
      },
      onRootResponse(_i, text) {
        const firstLine = text.split("\n").find((l) => l.trim().length > 0) ?? ""
        console.log(`  ${c.cyan("root")}: ${firstLine.slice(0, 100)}`)
      },
      onReplBlock(_i, code, result) {
        const codePreview = code.split("\n")[0] ?? ""
        console.log(`  ${c.yellow("repl")}: ran \`${codePreview.slice(0, 60)}…\` ${c.dim(`(${result.executionTimeMs.toFixed(0)}ms)`)}`)
        for (const line of result.stdout.split("\n").filter(Boolean).slice(0, 4)) {
          console.log(c.dim(`        ↳ ${line.slice(0, 90)}`))
        }
      },
      onSubLLMCall(_i, prompt) {
        console.log(`  ${c.green("sub-LM")}: ${prompt.slice(0, 80).replace(/\n/g, " ")}…`)
      },
      onFinalAnswer(marker) {
        console.log(c.dim(`  (final via ${marker.kind})`))
      },
    },
  })

  const t0 = Date.now()
  const result = await rlm.completion(context, "I'm looking for a magic number. What is it?")
  const secs = ((Date.now() - t0) / 1000).toFixed(1)

  console.log(c.bold("\n=== result ==="))
  const ok = result.answer.includes(answer)
  console.log(`  expected : ${c.yellow(answer)}`)
  console.log(`  answer   : ${ok ? c.green(result.answer) : c.red(result.answer)}`)
  console.log(`  verdict  : ${ok ? c.green("CORRECT ✓") : c.red("WRONG ✗")}`)
  console.log(
    c.dim(
      `  stats    : ${result.iterations} iterations, ${result.rootCalls} root calls, ${result.subCalls} sub calls, ${secs}s\n`,
    ),
  )
  console.log(
    c.dim(
      "Takeaway: the corpus never fit in a prompt — the model navigated it programmatically\n" +
        "and recursed into a sub-LM to extract the answer.\n",
    ),
  )

  if (!ok) process.exit(1)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err)
  process.exit(1)
})
