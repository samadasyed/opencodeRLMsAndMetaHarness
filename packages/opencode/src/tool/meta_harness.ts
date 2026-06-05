/**
 * `meta_harness_iterate` opencode tool.
 *
 * Wraps the Meta-Harness runner so an opencode agent can drive a harness
 * search from inside a session. The tool does NOT stream individual model
 * calls back to the agent — it returns a structured summary, keeping the
 * agent's context window free of the proposer's tool-call trace.
 *
 * The caller supplies a path to an evaluator module they wrote; we import
 * it via dynamic ESM (`pathToFileURL` to keep Windows happy). The runner
 * persists everything under `rootDir`, so the agent can later read the
 * frontier / evolution summary via normal `read` / `grep` tools.
 */

import { Effect, Schema } from "effect"
import { pathToFileURL } from "node:url"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import * as Tool from "./tool"
import DESCRIPTION from "./meta_harness.txt"
import {
  makeLayout,
  runSearch,
  nativeProposer,
  claudeCodeProposer,
  type Evaluator,
} from "@opencode-ai/meta-harness"
import type { LanguageModel } from "ai"

const DEFAULT_ITERATIONS = 1
const MAX_ITERATIONS_PER_CALL = 10

export const Parameters = Schema.Struct({
  rootDir: Schema.String.annotate({
    description: "Path where candidates/ and logs/ live. Absolute or relative to opencode's cwd. Created if missing.",
  }),
  run: Schema.optional(Schema.String).annotate({
    description: 'Logical run id; isolates this run\'s logs under logs/<run>/. Defaults to "default".',
  }),
  iterations: Schema.optional(Schema.Number).annotate({
    description: `Search iterations to run in this call. Default ${DEFAULT_ITERATIONS}, capped at ${MAX_ITERATIONS_PER_CALL}.`,
  }),
  evaluatorPath: Schema.String.annotate({
    description:
      "Absolute path to a TS/JS module whose default export implements { tasks(), evaluate(dir, task, opts), validate? }.",
  }),
  provider: Schema.optional(Schema.Literals(["openai", "anthropic", "claude-code"])).annotate({
    description: 'Proposer provider. Defaults to "openai". "claude-code" subprocesses the claude CLI.',
  }),
  model: Schema.optional(Schema.String).annotate({
    description: 'Model id for the proposer (e.g. "gpt-4o-mini", "claude-haiku-4-5-20251001", "opus").',
  }),
  domain: Schema.optional(Schema.String).annotate({
    description: "Optional one-line description of the search domain injected into the system prompt.",
  }),
  harnessSpec: Schema.optional(Schema.String).annotate({
    description: "Optional description of how candidate harnesses should be structured.",
  }),
  finalHeldOut: Schema.optional(Schema.Boolean).annotate({
    description: "If true, run a final held-out evaluation pass after the iterations complete.",
  }),
})

type Metadata = {
  rootDir: string
  run: string
  iterations: number
  topFrontier: Array<{ candidate: string; primary: number; axis?: string }>
  heldOutSummary: Array<{ candidate: string; task: string; primary: number }>
}

export const MetaHarnessTool = Tool.define<typeof Parameters, Metadata, never>(
  "meta_harness_iterate",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          yield* ctx.ask({
            permission: "meta_harness",
            patterns: [params.rootDir],
            always: [params.rootDir],
            metadata: {
              rootDir: params.rootDir,
              evaluatorPath: params.evaluatorPath,
              provider: params.provider,
              model: params.model,
            },
          })

          const rootDir = path.isAbsolute(params.rootDir)
            ? params.rootDir
            : path.resolve(process.cwd(), params.rootDir)
          yield* Effect.tryPromise({
            try: () => mkdir(rootDir, { recursive: true }),
            catch: (err) => (err instanceof Error ? err : new Error(String(err))),
          })

          const evaluator = yield* Effect.tryPromise({
            try: () => loadEvaluator(params.evaluatorPath),
            catch: (err) => (err instanceof Error ? err : new Error(String(err))),
          })

          const proposer = yield* Effect.tryPromise({
            try: () =>
              buildProposer({
                provider: params.provider ?? "openai",
                model: params.model ?? "gpt-4o-mini",
                domain: params.domain,
                harnessSpec: params.harnessSpec,
              }),
            catch: (err) => (err instanceof Error ? err : new Error(String(err))),
          })

          const iterations = clamp(
            params.iterations ?? DEFAULT_ITERATIONS,
            1,
            MAX_ITERATIONS_PER_CALL,
          )
          const run = params.run ?? "default"
          const layout = makeLayout(rootDir, run)

          const result = yield* Effect.tryPromise({
            try: () =>
              runSearch({
                layout,
                proposer,
                evaluator,
                iterations,
                finalHeldOut: params.finalHeldOut ?? false,
              }),
            catch: (err) =>
              err instanceof Error ? err : new Error(`Meta-Harness search failed: ${String(err)}`),
          })

          const topFrontier = result.finalFrontier.pareto.slice(0, 5).map((entry) => ({
            candidate: entry.candidate,
            primary: entry.score.primary,
            axis: entry.axis,
          }))
          const heldOutSummary = result.heldOutResults.map((r) => ({
            candidate: r.candidate,
            task: r.task,
            primary: r.score.primary,
          }))

          const summary = formatSummary({
            iterations: result.iterations,
            topFrontier,
            heldOutSummary,
            rootDir,
            run,
          })

          const metadata: Metadata = {
            rootDir,
            run,
            iterations: result.iterations.length,
            topFrontier,
            heldOutSummary,
          }
          yield* ctx.metadata({ title: `meta-harness: ${run}`, metadata })

          return {
            title: `meta-harness: ${run} (${result.iterations.length} iter)`,
            output: summary,
            metadata,
          }
        }).pipe(Effect.orDie),
    } satisfies Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)

interface BuildProposerInput {
  provider: "openai" | "anthropic" | "claude-code"
  model: string
  domain?: string
  harnessSpec?: string
}

async function buildProposer(input: BuildProposerInput) {
  if (input.provider === "claude-code") {
    return claudeCodeProposer({
      model: input.model,
      domain: input.domain,
      harnessSpec: input.harnessSpec,
    })
  }
  const model = await buildModel(input.provider, input.model)
  return nativeProposer({
    model,
    domain: input.domain,
    harnessSpec: input.harnessSpec,
  })
}

async function buildModel(provider: "openai" | "anthropic", model: string): Promise<LanguageModel> {
  if (provider === "openai") {
    const { openai } = await import("@ai-sdk/openai")
    return openai(model)
  }
  const { anthropic } = await import("@ai-sdk/anthropic")
  return anthropic(model)
}

async function loadEvaluator(p: string): Promise<Evaluator> {
  const resolved = path.isAbsolute(p) ? p : path.resolve(process.cwd(), p)
  const mod = await import(pathToFileURL(resolved).href)
  const ev = (mod as { default?: unknown }).default ?? mod
  if (!ev || typeof (ev as Evaluator).evaluate !== "function" || typeof (ev as Evaluator).tasks !== "function") {
    throw new Error(
      `Evaluator at ${p} must export a default object implementing { tasks(), evaluate() }.`,
    )
  }
  return ev as Evaluator
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.floor(value)))
}

interface FormatSummaryInput {
  iterations: Array<{
    iteration: number
    proposed: number
    evaluated: number
    bestPrimary: number
    delta: number
    durationSeconds: number
  }>
  topFrontier: Array<{ candidate: string; primary: number; axis?: string }>
  heldOutSummary: Array<{ candidate: string; task: string; primary: number }>
  rootDir: string
  run: string
}

function formatSummary(input: FormatSummaryInput): string {
  const lines: string[] = []
  lines.push(`Meta-Harness search complete. Root: ${input.rootDir}  Run: ${input.run}`)
  lines.push("")
  lines.push("Iterations:")
  for (const it of input.iterations) {
    lines.push(
      `  iter ${it.iteration}: best=${it.bestPrimary.toFixed(3)} delta=${it.delta.toFixed(3)} ` +
        `proposed=${it.proposed} evaluated=${it.evaluated} time=${it.durationSeconds.toFixed(1)}s`,
    )
  }
  lines.push("")
  lines.push("Top frontier:")
  for (const entry of input.topFrontier) {
    lines.push(
      `  ${entry.candidate}  primary=${entry.primary.toFixed(3)}  axis=${entry.axis ?? "-"}`,
    )
  }
  if (input.heldOutSummary.length > 0) {
    lines.push("")
    lines.push("Held-out results:")
    for (const r of input.heldOutSummary) {
      lines.push(`  ${r.candidate}/${r.task}: ${r.primary.toFixed(3)}`)
    }
  }
  return lines.join("\n")
}
