#!/usr/bin/env bun
/**
 * Minimal CLI for running a Meta-Harness search.
 *
 * The CLI is intentionally thin: real users supply their own `Evaluator`,
 * since "what does it mean to score a harness" is domain-specific. We do
 * however provide a tiny `--smoke` mode that exercises the loop end-to-end
 * using a stubbed evaluator so you can sanity-check your install.
 *
 * Real usage:
 *   bun run packages/meta-harness/src/cli.ts \
 *     --root ./work \
 *     --run my-run \
 *     --iterations 5 \
 *     --provider openai --model gpt-4o-mini \
 *     --evaluator ./my-evaluator.ts
 */

import { pathToFileURL } from "node:url"
import path from "node:path"
import { argv, exit } from "node:process"
import { makeLayout } from "./filesystem"
import { runSearch, type RunnerEvents } from "./runner"
import { nativeProposer } from "./proposer/native"
import { claudeCodeProposer } from "./proposer/claude-code"
import type { Evaluator, Task, EvalResult } from "./types"
import type { LanguageModel } from "ai"

interface CliArgs {
  rootDir: string
  run: string
  iterations: number
  provider: "openai" | "anthropic" | "claude-code"
  model: string
  evaluatorPath?: string
  smoke: boolean
  verbose: boolean
  finalHeldOut: boolean
}

function parseArgs(): CliArgs {
  const args = argv.slice(2)
  const out: Partial<CliArgs> = {
    rootDir: "./meta-harness-work",
    run: "default",
    iterations: 5,
    provider: "openai",
    model: "gpt-4o-mini",
    smoke: false,
    verbose: false,
    finalHeldOut: false,
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    switch (a) {
      case "--root":
        out.rootDir = args[++i]
        break
      case "--run":
        out.run = args[++i]
        break
      case "--iterations":
        out.iterations = Number(args[++i])
        break
      case "--provider":
        out.provider = args[++i] as CliArgs["provider"]
        break
      case "--model":
        out.model = args[++i]
        break
      case "--evaluator":
        out.evaluatorPath = args[++i]
        break
      case "--smoke":
        out.smoke = true
        break
      case "--final-held-out":
        out.finalHeldOut = true
        break
      case "--verbose":
      case "-v":
        out.verbose = true
        break
      case "--help":
      case "-h":
        help()
        exit(0)
        break
      default:
        console.error(`Unknown arg: ${a}`)
        help()
        exit(1)
    }
  }
  return out as CliArgs
}

function help(): void {
  console.error(`meta-harness — agentic harness search loop

  --root <dir>             Where candidates/, logs/ live (default ./meta-harness-work)
  --run <name>             Logical run id (default "default")
  --iterations <n>         Number of search iterations (default 5)
  --provider <p>           "openai" | "anthropic" | "claude-code" (default openai)
  --model <id>             Model id for the proposer (default gpt-4o-mini)
  --evaluator <path>       Path to a TS/JS module exporting \`default: Evaluator\`.
                           Required unless --smoke is set.
  --smoke                  Use a built-in stub evaluator for an end-to-end dry run.
  --final-held-out         Run a held-out evaluation pass at the end.
  -v, --verbose            Print iteration events to stderr.
  -h, --help               This message.

Environment:
  OPENAI_API_KEY / ANTHROPIC_API_KEY    Required for the corresponding provider.
`)
}

async function loadEvaluator(p: string): Promise<Evaluator> {
  const resolved = path.isAbsolute(p) ? p : path.resolve(process.cwd(), p)
  const mod = await import(pathToFileURL(resolved).href)
  const ev = (mod as { default?: unknown }).default ?? mod
  if (!ev || typeof (ev as Evaluator).evaluate !== "function") {
    throw new Error(`Evaluator at ${p} must export a default object implementing { tasks(), evaluate() }`)
  }
  return ev as Evaluator
}

/**
 * Stub evaluator used by --smoke. Returns a deterministic pseudo-score per
 * (candidate, task) so we can exercise the whole loop without an LLM call.
 */
function smokeEvaluator(): Evaluator {
  const tasks: Task[] = [
    { name: "smoke-train" },
    { name: "smoke-val" },
    { name: "smoke-test", heldOut: true },
  ]
  return {
    tasks: () => tasks,
    async evaluate(_dir, task): Promise<EvalResult> {
      const seed = hashString(`${task.name}-${Math.floor(Math.random() * 1_000_000)}`) / 0xffffffff
      return {
        candidate: "(filled by runner)",
        task: task.name,
        score: { primary: round(seed, 3) },
        runtimeSeconds: 0.01,
        trace: `[smoke] ${task.name} -> ${round(seed, 3).toFixed(3)}`,
      }
    },
    async validate() {
      return null
    },
  }
}

function hashString(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = (h * 0x01000193) >>> 0
  }
  return h
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

async function buildModel(provider: "openai" | "anthropic", model: string): Promise<LanguageModel> {
  if (provider === "openai") {
    const { openai } = await import("@ai-sdk/openai")
    return openai(model)
  }
  const { anthropic } = await import("@ai-sdk/anthropic")
  return anthropic(model)
}

async function main(): Promise<void> {
  const args = parseArgs()
  const layout = makeLayout(args.rootDir, args.run)

  const proposer =
    args.provider === "claude-code"
      ? claudeCodeProposer({ model: args.model })
      : nativeProposer({ model: await buildModel(args.provider, args.model) })

  const evaluator = args.smoke
    ? smokeEvaluator()
    : await (async () => {
        if (!args.evaluatorPath) {
          console.error("Either --smoke or --evaluator is required.")
          help()
          exit(1)
        }
        return loadEvaluator(args.evaluatorPath as string)
      })()

  const events: RunnerEvents | undefined = args.verbose
    ? {
        onIterationStart(it, snap) {
          process.stderr.write(
            `[mh] iteration ${it} start best=${snap.bestPrimary.toFixed(3)}\n`,
          )
        },
        onIterationEnd(it, summary) {
          process.stderr.write(
            `[mh] iteration ${it} end proposed=${summary.proposed} evaluated=${summary.evaluated} best=${summary.bestPrimary.toFixed(3)} delta=${summary.delta.toFixed(3)} time=${summary.durationSeconds.toFixed(1)}s\n`,
          )
        },
        onProposalDiscovered(it, p) {
          process.stderr.write(`[mh] proposal ${p.name} (axis=${p.axis ?? "-"}) at iter ${it}\n`)
        },
        onValidationResult(it, name, err) {
          process.stderr.write(`[mh] validate ${name} at iter ${it}: ${err ?? "ok"}\n`)
        },
        onEvaluationResult(it, r) {
          process.stderr.write(
            `[mh] eval ${r.candidate} on ${r.task} at iter ${it}: ${r.score.primary.toFixed(3)}\n`,
          )
        },
        onFinalHeldOutStart(systems) {
          process.stderr.write(`[mh] final held-out for ${systems.length} systems: ${systems.join(", ")}\n`)
        },
      }
    : undefined

  const result = await runSearch({
    layout,
    proposer,
    evaluator,
    iterations: args.iterations,
    finalHeldOut: args.finalHeldOut,
    events,
  })

  process.stdout.write(`\nSearch complete. ${result.iterations.length} iterations.\n`)
  for (const entry of result.finalFrontier.pareto.slice(0, 5)) {
    process.stdout.write(
      `  • ${entry.candidate}  primary=${entry.score.primary.toFixed(3)}  axis=${entry.axis ?? "-"}\n`,
    )
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err)
  exit(1)
})
