/**
 * Tiny provider-agnostic LLM client wrapper used by the RLM root LM and by
 * sub-LM calls inside the REPL. We deliberately keep this thin so the RLM
 * package has no hard dependency on opencode's full LLM stack: anything that
 * implements `LLMClient` works.
 *
 * The default factories use the Vercel AI SDK because it is already a
 * transitive dependency of opencode and supports both OpenAI and Anthropic
 * with one shape.
 */

import { generateText, type LanguageModel } from "ai"

export type Role = "system" | "user" | "assistant"

export interface Message {
  role: Role
  content: string
}

export interface CompletionOptions {
  maxTokens?: number
  temperature?: number
  /** Per-call hard wall clock timeout in ms. */
  timeoutMs?: number
}

export interface LLMClient {
  /** Identifier used in logs (e.g. "openai:gpt-5"). */
  readonly id: string
  /**
   * Run a single completion. `prompt` is either a string (treated as a user
   * message) or a full message list. Returns the assistant's text only — the
   * RLM does not need tool-calling at the client layer.
   */
  completion(prompt: string | Message[], opts?: CompletionOptions): Promise<string>
}

export interface UsageCounter {
  rootCalls: number
  subCalls: number
}

/**
 * Wrap any AI SDK LanguageModel into an LLMClient. The SDK already abstracts
 * over provider differences so this layer is purely about giving us the
 * `string -> string` shape the RLM main loop uses.
 */
export function aiSdkClient(model: LanguageModel, id?: string): LLMClient {
  return {
    id: id ?? (typeof (model as { modelId?: string }).modelId === "string" ? (model as { modelId: string }).modelId : "ai-sdk"),
    async completion(prompt, opts) {
      const messages = typeof prompt === "string" ? [{ role: "user" as const, content: prompt }] : prompt
      const controller = new AbortController()
      const timer = opts?.timeoutMs ? setTimeout(() => controller.abort(), opts.timeoutMs) : null
      try {
        const result = await generateText({
          model,
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          temperature: opts?.temperature,
          maxOutputTokens: opts?.maxTokens,
          abortSignal: controller.signal,
        })
        return result.text
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    },
  }
}

/**
 * Convenience factory for OpenAI models. Picks up `OPENAI_API_KEY` from the
 * environment. Avoids importing the provider at module load so consumers who
 * only want Anthropic don't pay for the OpenAI package.
 */
export async function openaiClient(model = "gpt-4o-mini"): Promise<LLMClient> {
  const { openai } = await import("@ai-sdk/openai")
  return aiSdkClient(openai(model), `openai:${model}`)
}

/**
 * Convenience factory for Anthropic models. Picks up `ANTHROPIC_API_KEY`.
 */
export async function anthropicClient(model = "claude-haiku-4-5-20251001"): Promise<LLMClient> {
  const { anthropic } = await import("@ai-sdk/anthropic")
  return aiSdkClient(anthropic(model), `anthropic:${model}`)
}

/**
 * A deterministic in-memory client used by tests. It looks up the next
 * response in a queue and falls back to a default if the queue is empty.
 */
export function mockClient(responses: string[] = [], fallback = ""): LLMClient & { remaining(): number } {
  const queue = [...responses]
  return {
    id: "mock",
    async completion() {
      return queue.length > 0 ? (queue.shift() as string) : fallback
    },
    remaining() {
      return queue.length
    },
  }
}
