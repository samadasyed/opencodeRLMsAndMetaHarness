/**
 * `rlm_complete` tool — exposes Recursive Language Models inside opencode.
 *
 * The tool spawns an isolated RLM loop using the @opencode-ai/rlm package.
 * It takes a query plus either inline context or a file path, runs the
 * recursive REPL loop, and returns only the final answer. The intermediate
 * REPL trace is deliberately kept *out* of the agent's context window —
 * pulling it back in would defeat the purpose of using RLM.
 *
 * Models supported: anything addressable as `provider/model` where provider
 * is `openai` or `anthropic`. The default is whatever opencode is configured
 * with via OPENAI_API_KEY/ANTHROPIC_API_KEY, with model "gpt-4o-mini".
 */

import { Effect, Schema } from "effect"
import { readFile } from "node:fs/promises"
import * as path from "node:path"
import * as Tool from "./tool"
import DESCRIPTION from "./rlm.txt"
import { RLM, openaiClient, anthropicClient, type LLMClient } from "@opencode-ai/rlm"

const MAX_INLINE_CONTEXT = 8 * 1024 * 1024 // 8MB
const MAX_FILE_BYTES = 64 * 1024 * 1024 // 64MB
const DEFAULT_MAX_ITERATIONS = 10
const ABSOLUTE_MAX_ITERATIONS = 30

export const Parameters = Schema.Struct({
  query: Schema.String.annotate({
    description: "The question the recursive LM should answer about the provided context.",
  }),
  context: Schema.optional(Schema.String).annotate({
    description:
      "Inline corpus to reason over. Provide either this or `contextPath`. Capped at 8MB.",
  }),
  contextPath: Schema.optional(Schema.String).annotate({
    description:
      "Absolute path to a file whose contents become the corpus. Capped at 64MB. Use this for large inputs.",
  }),
  maxIterations: Schema.optional(Schema.Number).annotate({
    description: `Hard cap on root-loop iterations (default ${DEFAULT_MAX_ITERATIONS}, max ${ABSOLUTE_MAX_ITERATIONS}).`,
  }),
  flavor: Schema.optional(Schema.Literals(["js", "python"])).annotate({
    description: 'REPL backend: "js" (in-process Node vm, default) or "python" (subprocess).',
  }),
  rootModel: Schema.optional(Schema.String).annotate({
    description:
      'Root LM identifier as "provider/model" (e.g. "openai/gpt-5", "anthropic/claude-haiku-4-5-20251001"). Defaults to "openai/gpt-4o-mini".',
  }),
  subModel: Schema.optional(Schema.String).annotate({
    description: "Sub-LM identifier. Defaults to the same value as `rootModel`.",
  }),
})

type Metadata = {
  iterations: number
  rootCalls: number
  subCalls: number
  rootModel: string
  subModel: string
  contextChars: number
}

export const RLMTool = Tool.define<typeof Parameters, Metadata, never>(
  "rlm_complete",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          if (!params.context && !params.contextPath) {
            throw new Error("Either `context` or `contextPath` must be provided to rlm_complete.")
          }
          if (params.context && params.contextPath) {
            throw new Error("Provide only one of `context` or `contextPath`, not both.")
          }

          yield* ctx.ask({
            permission: "rlm",
            patterns: ["*"],
            always: ["*"],
            metadata: {
              query: params.query,
              contextPath: params.contextPath,
              rootModel: params.rootModel,
              subModel: params.subModel,
              flavor: params.flavor,
            },
          })

          let corpus: string
          if (params.contextPath) {
            const resolved = path.isAbsolute(params.contextPath)
              ? params.contextPath
              : path.resolve(process.cwd(), params.contextPath)
            const raw = yield* Effect.tryPromise({
              try: () => readFile(resolved),
              catch: (err) =>
                err instanceof Error
                  ? err
                  : new Error(`Failed to read context file at ${resolved}`),
            })
            if (raw.byteLength > MAX_FILE_BYTES) {
              throw new Error(
                `Context file too large: ${raw.byteLength} bytes exceeds the ${MAX_FILE_BYTES} byte cap.`,
              )
            }
            corpus = raw.toString("utf8")
          } else {
            corpus = params.context as string
            if (corpus.length > MAX_INLINE_CONTEXT) {
              throw new Error(
                `Inline context too large: ${corpus.length} chars exceeds the ${MAX_INLINE_CONTEXT} char cap. Use contextPath for a file.`,
              )
            }
          }

          const rootModelId = params.rootModel ?? "openai/gpt-4o-mini"
          const subModelId = params.subModel ?? rootModelId
          const rootClient = yield* Effect.tryPromise({
            try: () => buildClient(rootModelId),
            catch: (err) =>
              err instanceof Error ? err : new Error(`Failed to construct root LM client: ${err}`),
          })
          const subClient =
            rootModelId === subModelId
              ? rootClient
              : yield* Effect.tryPromise({
                  try: () => buildClient(subModelId),
                  catch: (err) =>
                    err instanceof Error ? err : new Error(`Failed to construct sub LM client: ${err}`),
                })

          const maxIterations = clamp(
            params.maxIterations ?? DEFAULT_MAX_ITERATIONS,
            1,
            ABSOLUTE_MAX_ITERATIONS,
          )

          const rlm = new RLM({
            rootClient,
            subClient,
            maxIterations,
            replFlavor: params.flavor ?? "js",
          })

          const result = yield* Effect.tryPromise({
            try: () => rlm.completion(corpus, params.query),
            catch: (err) =>
              err instanceof Error ? err : new Error(`RLM execution failed: ${String(err)}`),
          })

          const metadata: Metadata = {
            iterations: result.iterations,
            rootCalls: result.rootCalls,
            subCalls: result.subCalls,
            rootModel: rootModelId,
            subModel: subModelId,
            contextChars: corpus.length,
          }

          yield* ctx.metadata({
            title: `rlm: ${truncate(params.query, 60)}`,
            metadata,
          })

          return {
            title: `rlm: ${truncate(params.query, 60)}`,
            output: result.answer || "(empty answer)",
            metadata,
          }
        }).pipe(Effect.orDie),
    } satisfies Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.floor(value)))
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…"
}

/**
 * Build an LLM client from a "provider/model" identifier. We support the two
 * providers wired up in the package; anything else surfaces as a clear
 * error rather than silently falling through to "openai".
 */
async function buildClient(id: string): Promise<LLMClient> {
  const [provider, ...rest] = id.split("/")
  const model = rest.join("/")
  if (!provider || !model) {
    throw new Error(
      `Invalid model identifier "${id}". Expected "provider/model" (e.g. "openai/gpt-5").`,
    )
  }
  if (provider === "openai") return openaiClient(model)
  if (provider === "anthropic") return anthropicClient(model)
  throw new Error(`Unsupported provider "${provider}" in "${id}". Use "openai" or "anthropic".`)
}
