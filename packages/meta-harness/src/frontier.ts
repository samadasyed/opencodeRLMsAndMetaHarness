/**
 * Frontier tracking — i.e. which candidates from the search are currently
 * the best by primary score (overall and per-axis).
 *
 * The Meta-Harness paper uses a Pareto frontier over (score, cost) for some
 * experiments; for a generic library we keep it simple by tracking:
 *
 *   - `pareto`: top-N entries by primary score across the whole search
 *   - `perAxis`: best entry per `axis` label (so the proposer can see e.g.
 *     "best memory-size variant" vs "best retrieval variant")
 *
 * Both views are recomputed from scratch when a new evaluation lands; the
 * search is small (tens to hundreds of candidates) so a full re-scan is
 * cheap and simpler than incremental updates.
 */

import type {
  CandidateProposal,
  CandidateScore,
  EvalResult,
  FrontierEntry,
  FrontierSnapshot,
} from "./types"

const DEFAULT_TOP_N = 10

export interface FrontierInput {
  /** Map of candidate name -> the proposal that produced it. */
  proposals: Record<string, CandidateProposal>
  /** All evaluation results we have so far, candidate-major. */
  results: Record<string, EvalResult[]>
  /** Map of candidate name -> first iteration it appeared in. */
  iterations: Record<string, number>
}

export interface ComputeFrontierOptions {
  /** How many entries to keep in the `pareto` list. Default 10. */
  topN?: number
  /**
   * Reducer collapsing per-task scores into the candidate's primary score.
   * Default: arithmetic mean. Override for e.g. min (worst-case) or sum.
   */
  reduce?: (perTask: Record<string, CandidateScore>) => number
}

/**
 * Build a fresh `FrontierSnapshot` from the raw evaluation history. We use
 * the proposal's `axis` to drive per-axis grouping; candidates without an
 * axis are still eligible for `pareto`.
 */
export function computeFrontier(input: FrontierInput, opts: ComputeFrontierOptions = {}): FrontierSnapshot {
  const topN = opts.topN ?? DEFAULT_TOP_N
  const reduce = opts.reduce ?? mean

  const entries: FrontierEntry[] = []
  for (const [name, results] of Object.entries(input.results)) {
    if (results.length === 0) continue
    const perTask: Record<string, CandidateScore> = {}
    for (const r of results) perTask[r.task] = r.score
    const primary = reduce(perTask)
    if (!Number.isFinite(primary)) continue
    const proposal = input.proposals[name]
    entries.push({
      candidate: name,
      axis: proposal?.axis,
      score: { primary, metrics: aggregateMetrics(results) },
      perTask,
      iteration: input.iterations[name] ?? 0,
    })
  }

  entries.sort((a, b) => b.score.primary - a.score.primary)

  const pareto = entries.slice(0, topN)
  const perAxis: Record<string, FrontierEntry> = {}
  for (const entry of entries) {
    if (!entry.axis) continue
    const current = perAxis[entry.axis]
    if (!current || entry.score.primary > current.score.primary) perAxis[entry.axis] = entry
  }

  return { pareto, perAxis }
}

/** Compute the average of an iterable of numbers. NaN if empty. */
export function mean(scores: Record<string, CandidateScore>): number {
  const values = Object.values(scores).map((s) => s.primary)
  if (values.length === 0) return Number.NaN
  let sum = 0
  for (const v of values) sum += v
  return sum / values.length
}

/** Average all secondary metrics across tasks. Missing metrics are skipped. */
function aggregateMetrics(results: EvalResult[]): Record<string, number> {
  const sums: Record<string, { sum: number; count: number }> = {}
  for (const r of results) {
    if (!r.score.metrics) continue
    for (const [key, value] of Object.entries(r.score.metrics)) {
      if (!Number.isFinite(value)) continue
      const acc = sums[key] ?? { sum: 0, count: 0 }
      acc.sum += value
      acc.count += 1
      sums[key] = acc
    }
  }
  const out: Record<string, number> = {}
  for (const [key, acc] of Object.entries(sums)) {
    if (acc.count === 0) continue
    out[key] = acc.sum / acc.count
  }
  return out
}

/**
 * Return the best primary score in the snapshot, or 0 if empty. Used by the
 * runner to compute the per-iteration delta we print to stdout.
 */
export function bestPrimary(snapshot: FrontierSnapshot | null): number {
  if (!snapshot || snapshot.pareto.length === 0) return 0
  const head = snapshot.pareto[0]
  return head ? head.score.primary : 0
}
