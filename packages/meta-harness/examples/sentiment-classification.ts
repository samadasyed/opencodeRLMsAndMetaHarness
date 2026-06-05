/**
 * End-to-end smoke example for Meta-Harness on a tiny sentiment-classification
 * task. The dataset is hard-coded so the example runs offline; the only
 * external dependency is the LLM call inside each candidate harness.
 *
 * What we do:
 *
 *   - Define a base model client + 6 training examples and 4 held-out examples.
 *   - Provide an Evaluator that:
 *       * imports the candidate's `harness.ts` ESM module via dynamic import,
 *       * runs `predict(input)` for each example, computes accuracy,
 *       * persists predictions as the raw trace.
 *   - Drive the search with the native proposer.
 *
 * The point isn't to win the benchmark — it's to demonstrate the search
 * loop end-to-end with a real evaluator. Run:
 *
 *   OPENAI_API_KEY=… bun run packages/meta-harness/examples/sentiment-classification.ts
 */

import path from "node:path"
import { pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import {
  makeLayout,
  runSearch,
  nativeProposer,
  writeCandidate,
  type Evaluator,
  type Task,
  type EvalResult,
} from "../src/index"

const TRAIN = [
  { input: "This product is amazing, I love it.", target: "positive" },
  { input: "Worst purchase I've ever made.", target: "negative" },
  { input: "Honestly, it's fine — does the job.", target: "neutral" },
  { input: "Absolutely delighted with the quality!", target: "positive" },
  { input: "Broke after two days.", target: "negative" },
  { input: "It works as described, nothing surprising.", target: "neutral" },
]
const HELD_OUT = [
  { input: "Five stars, will buy again.", target: "positive" },
  { input: "Never buying from this seller again.", target: "negative" },
  { input: "Average product, average price.", target: "neutral" },
  { input: "Exceeded all my expectations!", target: "positive" },
]

const TASKS: Task[] = [
  { name: "train", heldOut: false },
  { name: "heldout", heldOut: true },
]

const evaluator: Evaluator = {
  tasks: () => TASKS,
  async validate(candidateDir) {
    const entry = path.join(candidateDir, "harness.ts")
    if (!existsSync(entry)) return `Missing harness.ts in ${candidateDir}`
    return null
  },
  async evaluate(candidateDir, task): Promise<EvalResult> {
    const entry = path.join(candidateDir, "harness.ts")
    const mod = (await import(pathToFileURL(entry).href + "?t=" + Date.now())) as {
      default?: { predict(input: string): Promise<string> | string }
      predict?: (input: string) => Promise<string> | string
    }
    const predict = (mod.default && "predict" in mod.default ? mod.default.predict.bind(mod.default) : mod.predict)
    if (typeof predict !== "function") {
      throw new Error("Candidate harness must export `predict` (default-export or named).")
    }
    const examples = task.name === "heldout" ? HELD_OUT : TRAIN
    const traceLines: string[] = []
    let correct = 0
    const start = Date.now()
    for (const ex of examples) {
      const pred = String((await predict(ex.input)) || "")
        .trim()
        .toLowerCase()
      const ok = pred === ex.target
      if (ok) correct += 1
      traceLines.push(`${ok ? "OK " : "MISS"}  pred="${pred}"  target=${ex.target}  input=${ex.input}`)
    }
    const accuracy = correct / examples.length
    return {
      candidate: "(filled by runner)",
      task: task.name,
      score: { primary: accuracy, metrics: { correct, total: examples.length } },
      runtimeSeconds: (Date.now() - start) / 1000,
      trace: traceLines.join("\n"),
    }
  },
}

async function seedBaseline(layout: ReturnType<typeof makeLayout>): Promise<void> {
  // Plant a deliberately weak baseline so the proposer has something to
  // compare against on iteration 1. Keyword matching, no LLM.
  await writeCandidate(layout, {
    name: "baseline_keyword",
    hypothesis: "Substring keyword classifier; no LLM. Useful as a floor.",
    axis: "no_llm",
    entrypoint: "harness.ts",
    components: { method: "keyword" },
    files: {
      "harness.ts": `\
export async function predict(input: string): Promise<string> {
  const text = input.toLowerCase();
  if (/(amazing|love|delight|five stars|exceed|great|wonderful)/.test(text)) return "positive";
  if (/(worst|broke|never|hate|terrible|bad)/.test(text)) return "negative";
  return "neutral";
}
`,
    },
  })
}

async function writeBriefForProposer(layout: ReturnType<typeof makeLayout>): Promise<void> {
  // Make the brief visible to the proposer via a top-level README.
  const brief = `\
# Sentiment classification — Meta-Harness search

## Goal
Maximise accuracy on the held-out sentiment classification task. Labels: positive, negative, neutral.

## Harness contract
Each candidate is a directory under ${layout.candidatesDir}/<name>/ containing a \`harness.ts\` file that exports an async \`predict(input: string): Promise<string>\` returning the label string ("positive", "negative", or "neutral").

## Examples (train)
${TRAIN.map((ex, i) => `${i + 1}. (${ex.target}) ${ex.input}`).join("\n")}

## Held-out
The runner reserves additional examples for the final held-out pass; you cannot see them.
`
  await writeFile(path.join(layout.rootDir, "README.md"), brief, "utf8")
}

async function main(): Promise<void> {
  const layout = makeLayout(path.resolve("./meta-harness-sentiment"), "demo")
  await seedBaseline(layout)
  await writeBriefForProposer(layout)

  const { openai } = await import("@ai-sdk/openai")
  const proposer = nativeProposer({
    model: openai(process.env.MH_MODEL ?? "gpt-4o-mini"),
    domain: "sentiment classification",
    harnessSpec:
      "Each candidate exports `async predict(input: string): Promise<\"positive\" | \"negative\" | \"neutral\">`. Use \"openai\" via the standard fetch-based client if you want LLM calls; assume OPENAI_API_KEY is in env.",
  })

  await runSearch({
    layout,
    proposer,
    evaluator,
    iterations: Number(process.env.MH_ITERATIONS ?? 2),
    finalHeldOut: true,
    events: {
      onIterationStart(it, snap) {
        console.log(`[mh] iter ${it} start  best=${snap.bestPrimary.toFixed(3)}`)
      },
      onIterationEnd(it, summary) {
        console.log(
          `[mh] iter ${it} end    proposed=${summary.proposed} evaluated=${summary.evaluated} best=${summary.bestPrimary.toFixed(3)}`,
        )
      },
      onEvaluationResult(_it, r) {
        console.log(`     eval ${r.candidate}/${r.task} → ${r.score.primary.toFixed(3)}`)
      },
    },
  })
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err)
  process.exit(1)
})
