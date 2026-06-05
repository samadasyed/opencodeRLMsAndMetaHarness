/**
 * RLM (Recursive Language Model) main loop.
 *
 * This is the JavaScript port of `RLM_REPL` from alexzhang13/rlm-minimal.
 * The contract is: given a root LM, a sub-LM, and a (potentially enormous)
 * context, the root LM iteratively writes ```` ```repl ```` blocks that we
 * execute. The REPL exposes the context as a global variable plus a
 * `sub_llm()` function for recursive sub-LM calls. The loop terminates when
 * the model emits a `FINAL(...)` or `FINAL_VAR(...)` marker.
 */

import type { LLMClient, Message } from "./llm-client"
import { ReplEnv, type ReplResult } from "./repl"
import { PythonReplEnv } from "./python-repl"
import {
  buildSystemPrompt,
  nextActionPrompt,
  DEFAULT_QUERY,
  type ReplFlavor,
} from "./prompts"
import {
  cleanVariableName,
  findCodeBlocks,
  findFinalAnswer,
  formatReplResult,
  truncateReplOutput,
  type FinalAnswer,
} from "./utils"

export interface RLMOptions {
  /** Client used for the root LM. */
  rootClient: LLMClient
  /**
   * Client used for sub-LM calls inside the REPL. Defaults to the same
   * client as the root (matching the reference's default). Pass a smaller
   * model here to get the cost-efficient behavior shown in the paper
   * (e.g. RLM(GPT-5-mini) outperforming GPT-5 on OOLONG).
   */
  subClient?: LLMClient
  /** Max root-loop iterations before we give up. The reference uses 10–20. */
  maxIterations?: number
  /** REPL backend selection. */
  replFlavor?: ReplFlavor
  /** Python binary path for the python backend (default: "python3"). */
  pythonBin?: string
  /** Optional setup code injected into the REPL before iterations begin. */
  setupCode?: string
  /** Per-block wall clock cap. */
  perBlockTimeoutMs?: number
  /** Per sub-LM call timeout. */
  subCallTimeoutMs?: number
  /** Optional callbacks for tracing the loop. */
  trace?: RLMTrace
}

export interface RLMTrace {
  onRootResponse?(iteration: number, text: string): void
  onReplBlock?(iteration: number, code: string, result: ReplResult): void
  onSubLLMCall?(iteration: number, prompt: string): void
  onFinalAnswer?(answer: FinalAnswer, resolved: string): void
  onIterationStart?(iteration: number, messages: Message[]): void
}

export interface RLMResult {
  answer: string
  iterations: number
  rootCalls: number
  subCalls: number
  /** The final transcript of root-LM messages, useful for debugging. */
  transcript: Message[]
}

const DEFAULT_MAX_ITERATIONS = 12

/**
 * Drive a single RLM completion. The signature follows the reference:
 * `completion(context, query)`.
 */
export async function completion(
  context: unknown,
  query: string | undefined,
  opts: RLMOptions,
): Promise<RLMResult> {
  const subClient = opts.subClient ?? opts.rootClient
  const realQuery = query ?? DEFAULT_QUERY
  const flavor = opts.replFlavor ?? "js"
  const maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS

  let subCalls = 0
  let rootCalls = 0

  const subClientTraced: LLMClient = {
    id: subClient.id,
    async completion(p, o) {
      subCalls += 1
      return subClient.completion(p, o)
    },
  }

  const env =
    flavor === "python"
      ? new PythonReplEnv({
          context,
          subClient: subClientTraced,
          setupCode: opts.setupCode,
          perBlockTimeoutMs: opts.perBlockTimeoutMs,
          subCallTimeoutMs: opts.subCallTimeoutMs,
          pythonBin: opts.pythonBin,
          onSubCall: (prompt) => opts.trace?.onSubLLMCall?.(currentIteration, prompt),
        })
      : new ReplEnv({
          context,
          subClient: subClientTraced,
          setupCode: opts.setupCode,
          perBlockTimeoutMs: opts.perBlockTimeoutMs,
          subCallTimeoutMs: opts.subCallTimeoutMs,
          onSubCall: (prompt) => opts.trace?.onSubLLMCall?.(currentIteration, prompt),
        })

  const transcript: Message[] = [{ role: "system", content: buildSystemPrompt(flavor) }]
  let currentIteration = 0
  let finalAnswerText: string | null = null
  let finalAnswerMarker: FinalAnswer | null = null

  try {
    for (let iteration = 0; iteration < maxIterations; iteration += 1) {
      currentIteration = iteration
      // Per-iteration "next action" message is appended fresh each turn so the
      // model gets the same dynamic guidance the reference issues.
      const stepMessages: Message[] = [
        ...transcript,
        { role: "user", content: nextActionPrompt(realQuery, iteration) },
      ]
      opts.trace?.onIterationStart?.(iteration, stepMessages)

      rootCalls += 1
      const response = await opts.rootClient.completion(stepMessages, {
        timeoutMs: opts.subCallTimeoutMs,
      })
      opts.trace?.onRootResponse?.(iteration, response)

      const codeBlocks = findCodeBlocks(response)
      if (codeBlocks.length > 0) {
        // Echo the model's response into the transcript first, then append
        // each block's REPL result as a user message. This matches the
        // reference's "Code executed: ... REPL output: ..." pattern.
        transcript.push({ role: "assistant", content: response })
        for (const code of codeBlocks) {
          const result = await env.codeExecution(code)
          opts.trace?.onReplBlock?.(iteration, code, result)
          transcript.push({
            role: "user",
            content: formatReplResult(code, result.stdout, result.stderr, result.newVars),
          })
        }
      } else {
        transcript.push({
          role: "assistant",
          content: response,
        })
      }

      const marker = findFinalAnswer(response)
      if (marker) {
        finalAnswerMarker = marker
        finalAnswerText = await resolveFinalAnswer(marker, env)
        if (finalAnswerText !== null) {
          opts.trace?.onFinalAnswer?.(marker, finalAnswerText)
          break
        }
      }
    }

    if (finalAnswerText === null) {
      // Out of iterations without a marker — ask the model to synthesize.
      // Mirrors the "if we reach here, no final answer was found" branch in
      // the reference.
      transcript.push({
        role: "user",
        content: nextActionPrompt(realQuery, maxIterations, true),
      })
      rootCalls += 1
      finalAnswerText = await opts.rootClient.completion(transcript, {
        timeoutMs: opts.subCallTimeoutMs,
      })
      finalAnswerText = finalAnswerText.trim()
      if (finalAnswerMarker === null) {
        // Best-effort: see if the synthesis response itself contains a
        // marker; otherwise treat the whole thing as the answer.
        const lateMarker = findFinalAnswer(finalAnswerText)
        if (lateMarker) {
          finalAnswerText = (await resolveFinalAnswer(lateMarker, env)) ?? finalAnswerText
        }
      }
    }
  } finally {
    if (env instanceof PythonReplEnv) {
      await env.close()
    }
  }

  return {
    answer: finalAnswerText ?? "",
    iterations: Math.min(currentIteration + 1, maxIterations),
    rootCalls,
    subCalls,
    transcript,
  }
}

/**
 * Resolve a FINAL marker to a string answer. For FINAL we return the inner
 * text; for FINAL_VAR we look up the variable in the REPL — falling back to
 * `null` (i.e. "not done yet") if it doesn't exist, matching the reference's
 * behavior of treating unknown variables as non-terminal.
 */
async function resolveFinalAnswer(marker: FinalAnswer, env: ReplEnv | PythonReplEnv): Promise<string | null> {
  if (marker.kind === "FINAL") {
    return truncateReplOutput(marker.content)
  }
  const name = cleanVariableName(marker.content)
  const value =
    env instanceof ReplEnv ? env.getVariable(name) : await env.getVariable(name)
  if (value === undefined || value === null) {
    return null
  }
  return truncateReplOutput(String(value))
}

/**
 * Convenience class mirroring the reference's `RLM_REPL` shape — useful for
 * consumers that want a stateful object rather than a function call.
 */
export class RLM {
  constructor(private readonly opts: RLMOptions) {}

  completion(context: unknown, query?: string): Promise<RLMResult> {
    return completion(context, query, this.opts)
  }
}
