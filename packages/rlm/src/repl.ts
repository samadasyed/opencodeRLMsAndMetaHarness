/**
 * JavaScript REPL environment for Recursive Language Models.
 *
 * This is the JS analogue of the Python REPL in the reference RLM-minimal
 * codebase. The root LM emits ```` ```repl ```` blocks, we execute them
 * inside a Node `vm` Context that exposes:
 *
 *   - `context`     -> the (potentially huge) user-supplied corpus
 *   - `sub_llm`     -> async function for recursive sub-LM calls
 *   - `llm_query`   -> alias for sub_llm (the reference uses this name)
 *   - `print`       -> stdout-capturing console.log
 *   - `FINAL_VAR`   -> helper that returns a variable's string repr
 *   - a curated set of safe globals (Buffer, console, Math, JSON, etc.)
 *
 * State is persistent across calls — the LM iteratively builds buffers in
 * locals (e.g. `summaries.push(...)`) and the next iteration can read them.
 *
 * Security: this is *not* a hardened sandbox. `vm` contexts share the
 * underlying realm, prototype pollution can escape, and we expose Node
 * primitives like Buffer. Run this in an isolated process if you don't
 * trust the model's output. The RLM paper makes the same disclaimer: the
 * point is to give the LM general tools, not to sandbox arbitrary code.
 */

import vm from "node:vm"
import { performance } from "node:perf_hooks"
import type { LLMClient } from "./llm-client"

export interface ReplResult {
  stdout: string
  stderr: string
  /** The names of new top-level variables the code defined. */
  newVars: string[]
  executionTimeMs: number
}

export interface ReplEnvOptions {
  /**
   * The corpus / messages the root LM is reasoning over. Passed in as the
   * `context` global. We accept anything JSON-serialisable.
   */
  context: unknown
  /** Client used for sub_llm / llm_query inside the REPL. */
  subClient: LLMClient
  /** Optional setup code run once before the first model interaction. */
  setupCode?: string
  /**
   * Hard cap on a single REPL block's wall time. Generous by default because
   * the LM might do legitimate large loops.
   */
  perBlockTimeoutMs?: number
  /**
   * Hard cap on a single sub-LM call. We pass this through to the client.
   */
  subCallTimeoutMs?: number
  /**
   * Optional callback fired whenever sub_llm is invoked. Used for tracing
   * and cost tracking from the outside.
   */
  onSubCall?: (prompt: string) => void
}

const DEFAULT_BLOCK_TIMEOUT_MS = 60_000
const DEFAULT_SUB_TIMEOUT_MS = 5 * 60_000

export class ReplEnv {
  private readonly context: vm.Context
  /** Snapshot of global names at creation so we know what's "new". */
  private readonly baselineKeys: ReadonlySet<string>
  private readonly opts: ReplEnvOptions

  constructor(opts: ReplEnvOptions) {
    this.opts = opts

    // Build the sandbox globals. We keep it minimal-but-useful: standard
    // globals the LM expects in JS, plus our domain helpers.
    const sandbox: Record<string, unknown> = {
      console,
      Buffer,
      Math,
      JSON,
      Date,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Set,
      Map,
      RegExp,
      Symbol,
      Promise,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      // Standard Node primitives often handy for context manipulation.
      process: { env: {}, version: process.version, platform: process.platform },
      setTimeout,
      clearTimeout,
      // RLM-specific helpers below; bind to `this` so methods see the env.
      context: opts.context,
      print: (...args: unknown[]) => {
        // print() is the reference's stdout helper. We funnel into the
        // capture buffer set by `codeExecution`.
        const buf = (sandbox as { __stdout: string[] }).__stdout
        buf.push(args.map(formatForPrint).join(" "))
      },
      sub_llm: async (prompt: unknown, opts2?: { maxTokens?: number; temperature?: number }) => {
        return this.subLlmCall(prompt, opts2)
      },
      llm_query: async (prompt: unknown, opts2?: { maxTokens?: number; temperature?: number }) => {
        return this.subLlmCall(prompt, opts2)
      },
      FINAL_VAR: (name: string) => {
        // Mirrors the reference: this is mostly used implicitly through the
        // textual marker but the LM can also call it from inside code if it
        // really wants to.
        const value = (this.context as Record<string, unknown>)[name]
        return value === undefined ? `Error: Variable '${name}' not found in REPL environment` : String(value)
      },
      __stdout: [] as string[],
      __stderr: [] as string[],
    }

    this.context = vm.createContext(sandbox, {
      name: "rlm-repl",
      codeGeneration: { strings: true, wasm: false },
    })

    this.baselineKeys = new Set(Object.keys(sandbox))

    if (opts.setupCode) {
      // Run setup synchronously to fail loudly if the user-provided init is
      // broken; we discard its output.
      this.runScript(opts.setupCode, DEFAULT_BLOCK_TIMEOUT_MS)
    }
  }

  /**
   * The work-horse: execute a block of LM-authored code. Returns stdout,
   * stderr, the new globals it introduced, and timing. Blocks run inside an
   * async wrapper so the LM can `await sub_llm(...)` at the top level.
   */
  async codeExecution(code: string): Promise<ReplResult> {
    const start = performance.now()

    const stdout = this.context.__stdout as string[]
    const stderr = this.context.__stderr as string[]
    stdout.length = 0
    stderr.length = 0

    try {
      await this.runAsyncWithTopLevelAwait(code)
    } catch (err) {
      const message = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err)
      stderr.push(message)
    }

    const elapsed = performance.now() - start
    const newVars = Object.keys(this.context).filter(
      (k) => !this.baselineKeys.has(k) && !k.startsWith("__"),
    )

    return {
      stdout: stdout.join("\n"),
      stderr: stderr.join("\n"),
      newVars,
      executionTimeMs: elapsed,
    }
  }

  /** Read a top-level variable from the REPL. Used by FINAL_VAR resolution. */
  getVariable(name: string): unknown {
    if (!(name in (this.context as Record<string, unknown>))) return undefined
    return (this.context as Record<string, unknown>)[name]
  }

  /**
   * Wrap the LM's code in an async IIFE so it can use top-level await and so
   * thrown rejections come through cleanly. We do not rewrite the source —
   * V8 supports await inside an async function body, which is all we need.
   */
  private async runAsyncWithTopLevelAwait(code: string): Promise<void> {
    const wrapped = `(async () => {\n${code}\n})()`
    const script = new vm.Script(wrapped, { filename: "rlm-repl-block.js" })
    const promise = script.runInContext(this.context, {
      timeout: this.opts.perBlockTimeoutMs ?? DEFAULT_BLOCK_TIMEOUT_MS,
      breakOnSigint: true,
    }) as Promise<unknown>
    await promise
  }

  private runScript(code: string, timeoutMs: number): unknown {
    const script = new vm.Script(code, { filename: "rlm-repl-setup.js" })
    return script.runInContext(this.context, { timeout: timeoutMs, breakOnSigint: true })
  }

  private async subLlmCall(
    prompt: unknown,
    opts?: { maxTokens?: number; temperature?: number },
  ): Promise<string> {
    const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt)
    this.opts.onSubCall?.(text)
    try {
      const result = await this.opts.subClient.completion(text, {
        maxTokens: opts?.maxTokens,
        temperature: opts?.temperature,
        timeoutMs: this.opts.subCallTimeoutMs ?? DEFAULT_SUB_TIMEOUT_MS,
      })
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return `Error making sub-LLM query: ${message}`
    }
  }
}

/**
 * Best-effort pretty-print for `print()`. Uses JSON for objects and falls
 * back to String() if circular. We never throw inside print.
 */
function formatForPrint(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return String(value)
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
