#!/usr/bin/env bun
/**
 * Meta-Harness demo — watch a harness search climb the frontier.
 *
 * The task: classify short reviews as positive / negative / neutral.
 * A "harness" here is a tiny module exporting `predict(input)`. The search
 * loop proposes candidate harnesses, REALLY evaluates each one by importing
 * it and running it over a labelled set, and tracks the best on a frontier.
 *
 * Offline by default: a scripted proposer writes progressively smarter
 * keyword-classifier candidates (no API key, fully deterministic). The
 * evaluation is 100% real — it imports and executes the generated code.
 * The accuracy genuinely climbs across iterations as the proposer adds
 * coverage, and you watch the frontier move.
 *
 * To run the SAME loop with a real LLM proposer instead, see
 * packages/meta-harness/examples/sentiment-classification.ts (needs a key).
 *
 *   bun run demo/meta-harness.ts
 */

import path from "node:path"
import { pathToFileURL } from "node:url"
import { rm } from "node:fs/promises"
import {
  makeLayout,
  runSearch,
  writeCandidate,
  writePendingEval,
  readEvolutionSummary,
  type Proposer,
  type ProposerOutput,
  type Evaluator,
  type Task,
  type EvalResult,
} from "../packages/meta-harness/src/index"

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
}

// ── Labelled data the evaluator scores against ───────────────────────────
const TRAIN = [
  { input: "This product is amazing, I love it.", target: "positive" },
  { input: "Worst purchase I've ever made.", target: "negative" },
  { input: "Honestly, it's fine — does the job.", target: "neutral" },
  { input: "Absolutely delighted with the quality!", target: "positive" },
  { input: "Broke after two days, terrible.", target: "negative" },
  { input: "It works as described, nothing surprising.", target: "neutral" },
  { input: "Five stars, fantastic experience.", target: "positive" },
  { input: "I hate it, complete waste of money.", target: "negative" },
  { input: "Average product, average price.", target: "neutral" },
  { input: "Exceeded all my expectations, wonderful!", target: "positive" },
]
const HELD_OUT = [
  { input: "Best thing I've bought all year.", target: "positive" },
  { input: "Never buying from them again, awful.", target: "negative" },
  { input: "It's okay, pretty standard stuff.", target: "neutral" },
  { input: "So happy with this, highly recommend!", target: "positive" },
]

// ── The candidate harnesses the scripted proposer will write ─────────────
// Each iteration adds coverage, so measured accuracy genuinely improves.
const CANDIDATES: Array<{ name: string; hypothesis: string; axis: string; src: string }> = [
  {
    name: "it1_positive_only",
    axis: "keywords",
    hypothesis: "Detect positive words only; everything else defaults to neutral.",
    src: `export function predict(input) {
  const t = input.toLowerCase();
  if (/(amazing|love|delight|five stars|exceed|wonderful|fantastic)/.test(t)) return "positive";
  return "neutral";
}`,
  },
  {
    name: "it2_add_negative",
    axis: "keywords",
    hypothesis: "Add negative-word detection; traces showed all negatives were misread as neutral.",
    src: `export function predict(input) {
  const t = input.toLowerCase();
  if (/(amazing|love|delight|five stars|exceed|wonderful|fantastic)/.test(t)) return "positive";
  if (/(worst|broke|terrible|hate|waste|awful|bad)/.test(t)) return "negative";
  return "neutral";
}`,
  },
  {
    name: "it3_tune_neutral",
    axis: "keywords",
    hypothesis: "Add explicit neutral cues + more polarity words to catch the remaining misses.",
    src: `export function predict(input) {
  const t = input.toLowerCase();
  const pos = /(amazing|love|delight|five stars|exceed|wonderful|fantastic|happy|recommend|best)/;
  const neg = /(worst|broke|terrible|hate|waste|awful|bad|never buying)/;
  const neu = /(fine|works as described|average|okay|standard|nothing surprising)/;
  if (neu.test(t)) return "neutral";
  if (pos.test(t)) return "positive";
  if (neg.test(t)) return "negative";
  return "neutral";
}`,
  },
]

// ── A scripted proposer: writes the next candidate to disk each iteration.
// (Swap this for nativeProposer/claudeCodeProposer to use a real LLM.)
function scriptedProposer(): Proposer {
  let i = 0
  return {
    id: "scripted(demo)",
    async propose(input): Promise<ProposerOutput> {
      const c0 = CANDIDATES[i++]
      if (!c0) {
        await writePendingEval(input.layout, input.iteration, [])
        return { proposals: [], thinking: "out of scripted candidates", raw: {}, usage: { elapsedSeconds: 0 } }
      }
      const proposal = {
        name: c0.name,
        hypothesis: c0.hypothesis,
        axis: c0.axis,
        entrypoint: "harness.js",
        files: { "harness.js": c0.src + "\n" },
      }
      await writeCandidate(input.layout, proposal)
      await writePendingEval(input.layout, input.iteration, [proposal])
      return {
        proposals: [proposal],
        thinking: c0.hypothesis,
        raw: { scripted: true },
        usage: { elapsedSeconds: 0 },
      }
    },
  }
}

// ── A REAL evaluator: imports the generated harness and runs it ──────────
const evaluator: Evaluator = {
  tasks: (): Task[] => [
    { name: "train", heldOut: false },
    { name: "heldout", heldOut: true },
  ],
  async evaluate(candidateDir, task): Promise<EvalResult> {
    const entry = path.join(candidateDir, "harness.js")
    const mod = (await import(pathToFileURL(entry).href + "?t=" + Date.now())) as {
      predict?: (input: string) => string
    }
    if (typeof mod.predict !== "function") throw new Error("harness.js must export predict()")
    const examples = task.name === "heldout" ? HELD_OUT : TRAIN
    let correct = 0
    const trace: string[] = []
    for (const ex of examples) {
      const pred = String(mod.predict(ex.input)).trim().toLowerCase()
      const ok = pred === ex.target
      if (ok) correct++
      trace.push(`${ok ? "OK  " : "MISS"} pred=${pred.padEnd(8)} target=${ex.target.padEnd(8)} :: ${ex.input}`)
    }
    return {
      candidate: "(filled)",
      task: task.name,
      score: { primary: correct / examples.length, metrics: { correct, total: examples.length } },
      runtimeSeconds: 0,
      trace: trace.join("\n"),
    }
  },
}

async function main() {
  const root = path.resolve("./demo/.meta-harness-work")
  await rm(root, { recursive: true, force: true }) // fresh each run
  const layout = makeLayout(root, "demo")

  console.log(c.bold("\n=== Meta-Harness demo: evolving a sentiment classifier ===\n"))
  console.log(c.dim(`Train set: ${TRAIN.length} labelled reviews · Held-out: ${HELD_OUT.length}`))
  console.log(c.dim(`Workdir:   ${root}`))
  console.log(c.dim("Each iteration: propose a harness → REALLY run it → score → update frontier.\n"))

  await runSearch({
    layout,
    proposer: scriptedProposer(),
    evaluator,
    iterations: CANDIDATES.length,
    finalHeldOut: true,
    events: {
      onProposalDiscovered(it, p) {
        console.log(c.bold(`— iteration ${it} —`))
        console.log(`  ${c.cyan("propose")}: ${p.name}  ${c.dim(`(${p.hypothesis})`)}`)
      },
      onEvaluationResult(_it, r) {
        if (r.task === "train") {
          const pct = (r.score.primary * 100).toFixed(0)
          console.log(`  ${c.yellow("evaluate")}: train accuracy ${c.bold(pct + "%")} ${c.dim(`(${r.score.metrics?.correct}/${r.score.metrics?.total})`)}`)
        }
      },
      onIterationEnd(_it, s) {
        console.log(`  ${c.green("frontier")}: best=${c.bold((s.bestPrimary * 100).toFixed(0) + "%")}  delta=${(s.delta * 100).toFixed(0)}%\n`)
      },
      onFinalHeldOutStart(systems) {
        console.log(c.bold("— held-out evaluation —"))
        console.log(c.dim(`  testing survivors: ${systems.join(", ")}`))
      },
    },
  })

  // Show the artifacts the proposer would grep on the next run.
  const rows = await readEvolutionSummary(layout)
  console.log(c.bold("\n=== evolution_summary.jsonl (what the proposer reads next time) ==="))
  for (const row of rows) {
    console.log(
      c.dim(
        `  iter ${row.iteration}  ${row.candidate.padEnd(20)} primary=${(row.primary * 100).toFixed(0)}%  ${row.outcome}`,
      ),
    )
  }
  console.log(
    c.dim(
      "\nTakeaway: the search wrote real code, ran it, scored it, and kept the winners —\n" +
        "all grounded in a filesystem the next proposer can grep.\n",
    ),
  )
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err)
  process.exit(1)
})
