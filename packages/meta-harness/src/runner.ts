/**
 * Main Meta-Harness search loop.
 *
 * High level:
 *
 *   for iteration in 1..N:
 *     1. compute the current frontier and write it to disk
 *     2. invoke the proposer (it reads the filesystem, writes new candidates,
 *        and updates pending_eval.json)
 *     3. for each new candidate: validate, run every (non-held-out) task,
 *        persist the EvalResult + raw trace under logs/<run>/results
 *     4. append rows to evolution_summary.jsonl
 *     5. recompute and re-publish the frontier
 *
 *   then optionally run a final held-out evaluation over the surviving
 *   pareto-front entries, mirroring the reference's "Phase Final".
 *
 * Concurrency: candidates are evaluated in parallel up to `concurrency`
 * (default 4). Within each candidate the tasks are still evaluated
 * sequentially, since most evaluators are subprocess-heavy.
 */

import { performance } from "node:perf_hooks"
import {
  ensureLayout,
  appendEvolutionRow,
  readEvolutionSummary,
  readFrontier,
  writeCandidate,
  writeEvalResult,
  writeFrontier,
  writePendingEval,
  writeProposerIO,
  type HarnessLayout,
} from "./filesystem"
import { bestPrimary, computeFrontier } from "./frontier"
import type {
  CandidateProposal,
  CandidateScore,
  EvalResult,
  Evaluator,
  EvolutionRow,
} from "./types"
import type { Proposer } from "./proposer/types"

export interface RunnerOptions {
  layout: HarnessLayout
  proposer: Proposer
  evaluator: Evaluator
  /** Total iterations to run (default 5). */
  iterations?: number
  /** How many candidates to evaluate in parallel (default 4). */
  concurrency?: number
  /** If true, run the held-out evaluation pass at the end. */
  finalHeldOut?: boolean
  /** Optional abort signal for cooperative shutdown between iterations. */
  signal?: AbortSignal
  /** Optional callback for iteration-level events (for CLI / UI). */
  events?: RunnerEvents
}

export interface RunnerEvents {
  onIterationStart?(iteration: number, snapshot: { bestPrimary: number }): void
  onIterationEnd?(iteration: number, summary: IterationSummary): void
  onProposalDiscovered?(iteration: number, proposal: CandidateProposal): void
  onValidationResult?(iteration: number, name: string, error: string | null): void
  onEvaluationResult?(iteration: number, result: EvalResult): void
  onFinalHeldOutStart?(systems: string[]): void
}

export interface IterationSummary {
  iteration: number
  proposed: number
  evaluated: number
  scores: Record<string, number>
  bestPrimary: number
  delta: number
  durationSeconds: number
}

export interface RunnerResult {
  iterations: IterationSummary[]
  finalFrontier: ReturnType<typeof computeFrontier>
  heldOutResults: EvalResult[]
}

const DEFAULT_ITERATIONS = 5
const DEFAULT_CONCURRENCY = 4

export async function runSearch(opts: RunnerOptions): Promise<RunnerResult> {
  await ensureLayout(opts.layout)

  const iterations = opts.iterations ?? DEFAULT_ITERATIONS
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY)

  const allProposals: Record<string, CandidateProposal> = {}
  const allResults: Record<string, EvalResult[]> = {}
  const firstSeenIteration: Record<string, number> = {}
  const summaries: IterationSummary[] = []
  const startIteration = await resolveStartIteration(opts.layout)

  for (let i = 0; i < iterations; i += 1) {
    if (opts.signal?.aborted) break
    const iteration = startIteration + i
    const iterStart = performance.now()

    const existingFrontier = await readFrontier(opts.layout)
    opts.events?.onIterationStart?.(iteration, { bestPrimary: bestPrimary(existingFrontier) })

    // Propose
    const proposerOutput = await opts.proposer.propose({
      layout: opts.layout,
      iteration,
      numTasks: (await listTaskNames(opts.evaluator)).length,
      signal: opts.signal,
    })
    await writeProposerIO(opts.layout, iteration, {
      prompt: `(iteration ${iteration})`,
      response: proposerOutput.raw,
    })

    // Materialise proposals to disk (no-op if proposer already did)
    for (const proposal of proposerOutput.proposals) {
      if (Object.keys(proposal.files).length > 0) {
        await writeCandidate(opts.layout, proposal)
      }
      allProposals[proposal.name] = proposal
      firstSeenIteration[proposal.name] ??= iteration
      opts.events?.onProposalDiscovered?.(iteration, proposal)
    }

    // Validation pass
    const valid: CandidateProposal[] = []
    for (const proposal of proposerOutput.proposals) {
      const dir = opts.layout.candidateDir(proposal.name)
      const error = opts.evaluator.validate ? await opts.evaluator.validate(dir, proposal) : null
      opts.events?.onValidationResult?.(iteration, proposal.name, error)
      if (error === null) valid.push(proposal)
    }

    // Evaluate
    const tasks = (await listTasks(opts.evaluator)).filter((t) => !t.heldOut)
    const scores: Record<string, number> = {}

    await mapConcurrent(valid, concurrency, async (proposal) => {
      const dir = opts.layout.candidateDir(proposal.name)
      const perTask: Record<string, CandidateScore> = {}
      for (const task of tasks) {
        const result = await safeEvaluate(opts.evaluator, dir, task, opts)
        result.candidate = proposal.name
        await writeEvalResult(opts.layout, iteration, result)
        const bucket = (allResults[proposal.name] ??= [])
        bucket.push(result)
        perTask[task.name] = result.score
        opts.events?.onEvaluationResult?.(iteration, result)
      }
      const primary = mean(Object.values(perTask).map((s) => s.primary))
      scores[proposal.name] = primary
    })

    // Update evolution_summary.jsonl
    const previousBest = bestPrimary(existingFrontier)
    const proposeSeconds = (proposerOutput.usage?.elapsedSeconds ?? 0)
    const wallSeconds = (performance.now() - iterStart) / 1000
    const evalSeconds = Math.max(0, wallSeconds - proposeSeconds)
    for (let idx = 0; idx < valid.length; idx += 1) {
      const proposal = valid[idx]
      if (!proposal) continue
      const primary = scores[proposal.name] ?? 0
      const row: EvolutionRow = {
        iteration,
        candidate: proposal.name,
        primary: round(primary, 4),
        axis: proposal.axis,
        hypothesis: proposal.hypothesis,
        delta: previousBest ? round(primary - previousBest, 4) : null,
        outcome: primary > 0 ? `${primary.toFixed(3)} (${(primary - previousBest).toFixed(3)})` : "failed",
        components: proposal.components,
        timingSeconds:
          idx === 0
            ? {
                propose: round(proposeSeconds, 2),
                evaluate: round(evalSeconds, 2),
                wall: round(wallSeconds, 2),
              }
            : undefined,
      }
      await appendEvolutionRow(opts.layout, row)
    }

    // Refresh frontier
    const snapshot = computeFrontier({
      proposals: allProposals,
      results: allResults,
      iterations: firstSeenIteration,
    })
    await writeFrontier(opts.layout, snapshot)

    const summary: IterationSummary = {
      iteration,
      proposed: proposerOutput.proposals.length,
      evaluated: valid.length,
      scores,
      bestPrimary: bestPrimary(snapshot),
      delta: bestPrimary(snapshot) - previousBest,
      durationSeconds: wallSeconds,
    }
    summaries.push(summary)
    opts.events?.onIterationEnd?.(iteration, summary)
  }

  // Optional held-out pass
  const heldOutResults: EvalResult[] = []
  if (opts.finalHeldOut) {
    const tasks = (await listTasks(opts.evaluator)).filter((t) => t.heldOut)
    const snapshot = computeFrontier({
      proposals: allProposals,
      results: allResults,
      iterations: firstSeenIteration,
    })
    const survivors = uniqueByName(
      snapshot.pareto.concat(Object.values(snapshot.perAxis)),
    ).map((entry) => entry.candidate)
    opts.events?.onFinalHeldOutStart?.(survivors)
    for (const name of survivors) {
      const dir = opts.layout.candidateDir(name)
      for (const task of tasks) {
        const result = await safeEvaluate(opts.evaluator, dir, task, opts)
        result.candidate = name
        heldOutResults.push(result)
        await writeEvalResult(opts.layout, 9_999_999, result)
      }
    }
  }

  const finalFrontier = computeFrontier({
    proposals: allProposals,
    results: allResults,
    iterations: firstSeenIteration,
  })

  return { iterations: summaries, finalFrontier, heldOutResults }
}

async function safeEvaluate(
  evaluator: Evaluator,
  candidateDir: string,
  task: { name: string; heldOut?: boolean },
  opts: RunnerOptions,
): Promise<EvalResult> {
  try {
    const evaluationStart = performance.now()
    const result = await evaluator.evaluate(candidateDir, task, {
      logsDir: opts.layout.runDir,
      signal: opts.signal,
    })
    return {
      ...result,
      task: task.name,
      runtimeSeconds: result.runtimeSeconds ?? (performance.now() - evaluationStart) / 1000,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      candidate: "unknown",
      task: task.name,
      score: { primary: 0 },
      runtimeSeconds: 0,
      error: message,
    }
  }
}

async function resolveStartIteration(layout: HarnessLayout): Promise<number> {
  const rows = await readEvolutionSummary(layout)
  if (rows.length === 0) return 1
  let max = 0
  for (const row of rows) if (row.iteration > max) max = row.iteration
  return max + 1
}

async function listTasks(evaluator: Evaluator) {
  return Promise.resolve(evaluator.tasks())
}

async function listTaskNames(evaluator: Evaluator) {
  return (await listTasks(evaluator)).map((t) => t.name)
}

async function mapConcurrent<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  const workers: Promise<void>[] = []
  for (let i = 0; i < concurrency; i += 1) {
    workers.push(
      (async () => {
        while (queue.length > 0) {
          const item = queue.shift()
          if (item === undefined) return
          await fn(item)
        }
      })(),
    )
  }
  await Promise.all(workers)
}

function mean(values: number[]): number {
  if (values.length === 0) return 0
  let sum = 0
  for (const v of values) sum += v
  return sum / values.length
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function uniqueByName<T extends { candidate: string }>(entries: T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const entry of entries) {
    if (seen.has(entry.candidate)) continue
    seen.add(entry.candidate)
    out.push(entry)
  }
  return out
}
