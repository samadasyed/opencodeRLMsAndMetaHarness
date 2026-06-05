#!/usr/bin/env bun
/**
 * Minimal CLI for the RLM package.
 *
 * Usage:
 *   rlm --query "What is the magic number?" --file ./big.txt
 *   rlm --query "..." --stdin
 *   rlm --query "..." --file ./big.txt --root gpt-5 --sub gpt-5-mini --flavor python
 */

import { readFileSync } from "node:fs"
import { argv, exit, stdin } from "node:process"
import { RLM, openaiClient, anthropicClient, type LLMClient } from "./index"

interface Args {
  query: string
  contextSource: { kind: "file"; path: string } | { kind: "stdin" } | { kind: "inline"; text: string }
  rootModel: string
  subModel: string
  provider: "openai" | "anthropic"
  flavor: "js" | "python"
  maxIterations: number
  verbose: boolean
}

function parseArgs(): Args {
  const args = argv.slice(2)
  const opts: Partial<Args> & { contextSource?: Args["contextSource"] } = {
    rootModel: "gpt-4o-mini",
    subModel: "gpt-4o-mini",
    provider: "openai",
    flavor: "js",
    maxIterations: 12,
    verbose: false,
  }
  let i = 0
  const take = (flag: string) => {
    const value = args[++i]
    if (value === undefined) {
      console.error(`Missing value for ${flag}`)
      printHelp()
      exit(1)
    }
    return value as string
  }
  for (; i < args.length; i++) {
    const a = args[i] as string
    switch (a) {
      case "--query":
      case "-q":
        opts.query = take(a)
        break
      case "--file":
      case "-f":
        opts.contextSource = { kind: "file", path: take(a) }
        break
      case "--context":
      case "-c":
        opts.contextSource = { kind: "inline", text: take(a) }
        break
      case "--stdin":
        opts.contextSource = { kind: "stdin" }
        break
      case "--root":
        opts.rootModel = take(a)
        break
      case "--sub":
        opts.subModel = take(a)
        break
      case "--provider":
        opts.provider = take(a) as "openai" | "anthropic"
        break
      case "--flavor":
        opts.flavor = take(a) as "js" | "python"
        break
      case "--max-iterations":
        opts.maxIterations = Number(take(a))
        break
      case "--verbose":
      case "-v":
        opts.verbose = true
        break
      case "--help":
      case "-h":
        printHelp()
        exit(0)
        break
      default:
        console.error(`Unknown argument: ${a}`)
        printHelp()
        exit(1)
    }
  }
  if (!opts.query || !opts.contextSource) {
    console.error("Missing required --query and one of --file/--stdin/--context.")
    printHelp()
    exit(1)
  }
  return opts as Args
}

function printHelp() {
  console.error(`rlm — Recursive Language Model CLI

Required:
  --query, -q <text>           The question to answer.
  --file, -f <path>            Read context from a file.
  --stdin                      Read context from stdin.
  --context, -c <text>         Inline context string.

Optional:
  --root <model>               Root LM (default: gpt-4o-mini).
  --sub <model>                Sub LM (default: same as root).
  --provider <openai|anthropic>  Provider for both models (default: openai).
  --flavor <js|python>         REPL backend (default: js).
  --max-iterations <n>         Hard cap on root loop (default: 12).
  --verbose, -v                Print iteration traces to stderr.
  --help, -h                   This message.

Environment:
  OPENAI_API_KEY               Required for --provider openai.
  ANTHROPIC_API_KEY            Required for --provider anthropic.

Examples:
  rlm -q "Find the magic number" -f big.txt --root gpt-5 --sub gpt-5-mini
  cat repo.md | rlm -q "Summarize the architecture" --stdin --provider anthropic
`)
}

async function readContext(src: Args["contextSource"]): Promise<string> {
  if (src.kind === "inline") return src.text
  if (src.kind === "file") return readFileSync(src.path, "utf8")
  return new Promise<string>((resolve, reject) => {
    let buf = ""
    stdin.setEncoding("utf8")
    stdin.on("data", (chunk) => (buf += chunk))
    stdin.on("end", () => resolve(buf))
    stdin.on("error", reject)
  })
}

async function makeClient(args: Args, model: string): Promise<LLMClient> {
  if (args.provider === "anthropic") return anthropicClient(model)
  return openaiClient(model)
}

async function main() {
  const args = parseArgs()
  const context = await readContext(args.contextSource)
  const rootClient = await makeClient(args, args.rootModel)
  const subClient = args.rootModel === args.subModel ? rootClient : await makeClient(args, args.subModel)

  const rlm = new RLM({
    rootClient,
    subClient,
    maxIterations: args.maxIterations,
    replFlavor: args.flavor,
    trace: args.verbose
      ? {
          onIterationStart(iter) {
            process.stderr.write(`[rlm] iteration ${iter}\n`)
          },
          onRootResponse(iter, text) {
            process.stderr.write(`[rlm] root ${iter}: ${text.slice(0, 200).replace(/\n/g, " ")}…\n`)
          },
          onReplBlock(iter, _code, result) {
            process.stderr.write(`[rlm] repl ${iter}: ${result.executionTimeMs.toFixed(0)}ms, ${result.newVars.length} new vars\n`)
          },
          onSubLLMCall(iter, prompt) {
            process.stderr.write(`[rlm] sub ${iter}: ${prompt.slice(0, 120).replace(/\n/g, " ")}…\n`)
          },
          onFinalAnswer(marker) {
            process.stderr.write(`[rlm] final via ${marker.kind}\n`)
          },
        }
      : undefined,
  })

  const result = await rlm.completion(context, args.query)
  process.stdout.write(result.answer + "\n")
  if (args.verbose) {
    process.stderr.write(
      `[rlm] done in ${result.iterations} iterations (${result.rootCalls} root calls, ${result.subCalls} sub calls)\n`,
    )
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err)
  exit(1)
})
