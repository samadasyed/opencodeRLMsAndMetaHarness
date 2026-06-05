/**
 * Core type definitions for Meta-Harness.
 *
 * A "harness" here is a piece of code that wraps a fixed base model and
 * makes task-specific decisions: how to retrieve context, what to remember
 * between episodes, how to validate the model's answers, etc. Meta-Harness
 * searches *over* harnesses: each search iteration proposes one or more
 * candidate harnesses, evaluates them on tasks, and feeds the resulting
 * traces back into the next proposal step via a filesystem the proposer
 * agent can grep.
 */

/** Stable identifier for one candidate harness. */
export type CandidateName = string

/**
 * A proposal emitted by the proposer agent at the start of each iteration.
 * `pending_eval.json` in the reference Python implementation is a JSON file
 * containing exactly this shape — we keep the field names compatible.
 */
export interface CandidateProposal {
  /** Filename-safe slug; becomes the candidate's identity across the loop. */
  name: CandidateName
  /** Free-form note describing what this candidate is trying to improve. */
  hypothesis: string
  /**
   * The "axis" of variation, e.g. "memory_size", "retrieval_strategy",
   * "prompt_format". Useful for plots and for the proposer to diversify.
   */
  axis?: string
  /**
   * Source files to materialise on disk. Keys are relative paths under the
   * candidate's directory; values are full file contents. The runner writes
   * these before evaluation runs.
   */
  files: Record<string, string>
  /** Optional structured payload describing parameters of the harness. */
  components?: Record<string, unknown>
  /** Optional path (under the candidate dir) to the harness entry-point. */
  entrypoint?: string
}

/**
 * The score(s) returned by an evaluator for a single harness on a single
 * task slice (e.g. validation set). Multi-objective scoring is supported by
 * setting `metrics` and selecting which key the frontier uses.
 */
export interface CandidateScore {
  /** Primary scalar — higher is better. Used for frontier and reporting. */
  primary: number
  /** Optional extra metrics, e.g. token cost, latency, micro-F1. */
  metrics?: Record<string, number>
}

/**
 * The result of evaluating a candidate on one task. We keep the raw trace
 * (typically logs and per-example predictions) verbatim because the proposer
 * agent reads this back as its "execution trace" — that is the central
 * Meta-Harness insight (rich, ungrep-able diagnostic context).
 */
export interface EvalResult {
  candidate: CandidateName
  task: string
  score: CandidateScore
  /** Stdout/structured trace from the eval. */
  trace?: string
  /** Per-example predictions, if the evaluator surfaces them. */
  predictions?: unknown[]
  /** Wall-clock seconds. */
  runtimeSeconds: number
  /** Any error message if the candidate failed to load or run. */
  error?: string
}

/**
 * A task slice the evaluator can run a harness against. The "name" is used
 * in filesystem layout (logs/<task>/<candidate>/val.json), so keep it
 * filename-safe.
 */
export interface Task {
  name: string
  /** True if the task is part of the held-out test set. */
  heldOut?: boolean
  /** Free-form metadata; surfaced to the proposer in summary form. */
  meta?: Record<string, unknown>
}

/**
 * Pluggable evaluator interface. The runner calls `evaluate` once per
 * (candidate, task) pair. Implementations decide what running a candidate
 * means — for text classification it might be importing a Python module
 * and running `evaluate()`; for terminal-bench it might be running a
 * subprocess; for a coding benchmark it might be executing the harness
 * directly.
 */
export interface Evaluator {
  /**
   * The tasks this evaluator can run. The runner enumerates these per
   * iteration; pass `heldOut: true` for tasks that should only be used
   * after evolution completes.
   */
  tasks(): Promise<Task[]> | Task[]
  /**
   * Run a single candidate against a single task. The runner persists
   * `EvalResult` to disk under the candidate's logs dir.
   */
  evaluate(candidateDir: string, task: Task, opts: EvaluateOptions): Promise<EvalResult>
  /**
   * Lightweight syntax/import check before benchmarking. Return null if
   * the candidate is OK; return an error message if it should be skipped.
   * The reference's `validate_candidates` step. Optional — defaults to OK.
   */
  validate?(candidateDir: string, candidate: CandidateProposal): Promise<string | null>
}

export interface EvaluateOptions {
  /** Directory where logs/traces should be written. */
  logsDir: string
  /** Optional abort signal for cooperative cancellation. */
  signal?: AbortSignal
  /** Per-evaluation wall-clock budget in seconds. */
  timeoutSeconds?: number
}

/**
 * A Pareto frontier entry. We keep the top-N by primary score, with a slot
 * per axis to encourage diversity (matches the reference's `_pareto` /
 * per-axis frontier).
 */
export interface FrontierEntry {
  candidate: CandidateName
  axis?: string
  score: CandidateScore
  perTask: Record<string, CandidateScore>
  iteration: number
}

export interface FrontierSnapshot {
  /** Top candidates ordered by primary score, highest first. */
  pareto: FrontierEntry[]
  /** Best candidate per axis (key = axis label). */
  perAxis: Record<string, FrontierEntry>
}

/**
 * One row of the append-only `evolution_summary.jsonl`. The proposer reads
 * this file as its primary "what has been tried" log.
 */
export interface EvolutionRow {
  iteration: number
  candidate: CandidateName
  primary: number
  axis?: string
  hypothesis?: string
  delta: number | null
  outcome: string
  components?: Record<string, unknown>
  timingSeconds?: {
    propose: number
    evaluate: number
    wall: number
  }
}
