/**
 * Proposer interface.
 *
 * A "proposer" is whatever agent the search loop hands the filesystem to.
 * Two flavors ship in this package:
 *
 *   - `nativeProposer` — uses the Vercel AI SDK to run a tool-calling loop
 *     with a small set of filesystem tools (read, glob, grep, write, bash).
 *     Works with any AI SDK model (OpenAI, Anthropic, etc.).
 *   - `claudeCodeProposer` — subprocesses the `claude` CLI and parses its
 *     `--output-format stream-json` events. Matches the reference Python
 *     implementation exactly.
 *
 * Both return the same shape: the proposals they wrote to disk plus a free
 * text "thinking" trace for the iteration log.
 */

import type { CandidateProposal } from "../types"
import type { HarnessLayout } from "../filesystem"

export interface ProposerInput {
  layout: HarnessLayout
  iteration: number
  numTasks: number
  /** Optional run-specific instructions. */
  notes?: string
  /** Optional abort signal for cooperative cancellation. */
  signal?: AbortSignal
  /** Optional per-iteration wall clock cap in seconds. */
  timeoutSeconds?: number
}

export interface ProposerOutput {
  /** Proposals the proposer registered in pending_eval.json (or wrote directly). */
  proposals: CandidateProposal[]
  /** Free-form summary text the proposer emitted. */
  thinking: string
  /** Raw record we persist to iterations/<iter>/proposer.json. */
  raw: unknown
  /** Tokens / cost / etc., optional. */
  usage?: {
    inputTokens?: number
    outputTokens?: number
    costUsd?: number
    elapsedSeconds?: number
  }
}

export interface Proposer {
  /** Human-readable identifier for logs (e.g. "openai/gpt-5"). */
  readonly id: string
  /** Run one iteration of proposal. */
  propose(input: ProposerInput): Promise<ProposerOutput>
}
