/**
 * Public entry point for `@opencode-ai/meta-harness`.
 *
 * Usage:
 *   import { runSearch, makeLayout, nativeProposer } from "@opencode-ai/meta-harness"
 *   import { openai } from "@ai-sdk/openai"
 *
 *   const layout = makeLayout("./meta-harness-work", "run1")
 *   const proposer = nativeProposer({ model: openai("gpt-4o-mini") })
 *   const result = await runSearch({
 *     layout,
 *     proposer,
 *     evaluator: myEvaluator,
 *     iterations: 5,
 *   })
 */

export {
  makeLayout,
  ensureLayout,
  writeCandidate,
  readCandidate,
  listCandidates,
  writePendingEval,
  readPendingEval,
  writeEvalResult,
  writeFrontier,
  readFrontier,
  appendEvolutionRow,
  readEvolutionSummary,
  writeProposerIO,
  countEvolutionRows,
  isWithinRoot,
  type HarnessLayout,
} from "./filesystem"

export {
  computeFrontier,
  bestPrimary,
  type ComputeFrontierOptions,
  type FrontierInput,
} from "./frontier"

export {
  runSearch,
  type RunnerOptions,
  type RunnerResult,
  type RunnerEvents,
  type IterationSummary,
} from "./runner"

export {
  nativeProposer,
  claudeCodeProposer,
  buildSystemPrompt,
  buildIterationPrompt,
  type Proposer,
  type ProposerInput,
  type ProposerOutput,
  type ProposerPromptInput,
  type NativeProposerOptions,
  type ClaudeCodeProposerOptions,
} from "./proposer"

export type {
  CandidateName,
  CandidateProposal,
  CandidateScore,
  EvalResult,
  EvaluateOptions,
  Evaluator,
  EvolutionRow,
  FrontierEntry,
  FrontierSnapshot,
  Task,
} from "./types"
