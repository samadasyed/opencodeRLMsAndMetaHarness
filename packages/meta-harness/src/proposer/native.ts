/**
 * Native (AI SDK) proposer.
 *
 * Drives a tool-calling loop against any AI SDK `LanguageModel`. Tools are
 * deliberately limited to the minimum the Meta-Harness paradigm needs:
 *
 *   - read_file      : read a UTF-8 file
 *   - write_file     : write a UTF-8 file
 *   - list_dir       : list a directory non-recursively
 *   - glob           : enumerate files matching a glob pattern
 *   - grep           : substring or regex search across files
 *   - bash           : run a constrained bash command in the harness root
 *
 * All paths are constrained to live under `layout.rootDir`. The proposer
 * does NOT get network access; the only "side channel" is bash, which is
 * primarily useful for `wc -l`, `head`, `tail`, `python -c` syntax checks
 * — the operations it would do anyway via the more typed tools.
 */

import { generateText, tool, type LanguageModel, type ToolSet } from "ai"
import { z } from "zod"
import { spawn } from "node:child_process"
import { readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises"
import path from "node:path"
import { isWithinRoot } from "../filesystem"
import { buildSystemPrompt, buildIterationPrompt } from "./prompts"
import type { Proposer, ProposerInput, ProposerOutput } from "./types"
import type { CandidateProposal } from "../types"
import { readPendingEval, readCandidate, listCandidates } from "../filesystem"

export interface NativeProposerOptions {
  model: LanguageModel
  /** Optional id used in logs. Defaults to the model's modelId. */
  id?: string
  /** Optional domain string injected into the system prompt. */
  domain?: string
  /** Optional harness specification text. */
  harnessSpec?: string
  /** Hard cap on the number of tool-calling steps per iteration. */
  maxSteps?: number
  /** Max bytes the read_file tool will return for a single call. */
  maxReadBytes?: number
  /** Whether to enable the bash tool. Defaults to true. */
  enableBash?: boolean
}

const DEFAULT_MAX_STEPS = 60
const DEFAULT_MAX_READ_BYTES = 256 * 1024
const BASH_DEFAULT_TIMEOUT_MS = 60_000

export function nativeProposer(opts: NativeProposerOptions): Proposer {
  const id = opts.id ?? (typeof (opts.model as { modelId?: string }).modelId === "string" ? `ai-sdk:${(opts.model as { modelId: string }).modelId}` : "ai-sdk")
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS

  return {
    id,
    async propose(input: ProposerInput): Promise<ProposerOutput> {
      const start = Date.now()
      const system = buildSystemPrompt({
        layout: input.layout,
        iteration: input.iteration,
        numTasks: input.numTasks,
        domain: opts.domain,
        harnessSpec: opts.harnessSpec,
      })
      const userMessage = buildIterationPrompt({
        layout: input.layout,
        iteration: input.iteration,
        numTasks: input.numTasks,
        domain: opts.domain,
        notes: input.notes,
      })

      const tools = buildToolset({
        rootDir: input.layout.rootDir,
        maxReadBytes: opts.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
        enableBash: opts.enableBash ?? true,
        signal: input.signal,
      })

      const generation = await generateText({
        model: opts.model,
        system,
        prompt: userMessage,
        tools,
        // stopWhen omitted — we let the model emit a final text response to end naturally,
        // but cap on tool-call count to avoid runaway loops.
        stopWhen: ({ steps }) => steps.length >= maxSteps,
        abortSignal: input.signal,
      })

      const proposals = await discoverProposals(input)
      const elapsed = (Date.now() - start) / 1000

      return {
        proposals,
        thinking: generation.text,
        raw: {
          steps: generation.steps?.map((step) => ({
            toolCalls: step.toolCalls?.map((c) => ({
              name: c.toolName,
              input: "input" in c ? c.input : undefined,
            })),
            text: step.text,
          })),
        },
        usage: {
          inputTokens: generation.usage?.inputTokens,
          outputTokens: generation.usage?.outputTokens,
          elapsedSeconds: elapsed,
        },
      }
    },
  }
}

/**
 * Combine pending_eval.json + on-disk candidate directories into the
 * `CandidateProposal[]` the runner will execute. We accept both modes:
 * the proposer can either declare files via the runner (return them in
 * pending_eval) or write them directly via the `write_file` tool. In the
 * write-direct case the runner needs to load each candidate's metadata to
 * recover its hypothesis/axis/components.
 */
async function discoverProposals(input: ProposerInput): Promise<CandidateProposal[]> {
  const pending = await readPendingEval(input.layout)
  if (!pending || pending.candidates.length === 0) return []
  const proposals: CandidateProposal[] = []
  for (const announced of pending.candidates) {
    // Prefer the on-disk meta.json if it exists (proposer wrote files
    // directly); otherwise synthesize a minimal proposal so the runner can
    // still try to evaluate.
    const candidates = await listCandidates(input.layout)
    if (candidates.includes(announced.name)) {
      const loaded = await readCandidate(input.layout, announced.name)
      if (loaded) {
        proposals.push({ ...loaded, ...announced, files: loaded.files })
        continue
      }
    }
    proposals.push({
      name: announced.name,
      hypothesis: announced.hypothesis,
      axis: announced.axis,
      entrypoint: announced.entrypoint,
      components: announced.components,
      files: {},
    })
  }
  return proposals
}

interface ToolsetOptions {
  rootDir: string
  maxReadBytes: number
  enableBash: boolean
  signal?: AbortSignal
}

function buildToolset(options: ToolsetOptions): ToolSet {
  const ensureWithinRoot = (p: string): string => {
    const resolved = path.isAbsolute(p) ? p : path.resolve(options.rootDir, p)
    if (!isWithinRoot(options.rootDir, resolved)) {
      throw new Error(`Path "${p}" resolves outside the harness root ${options.rootDir}.`)
    }
    return resolved
  }

  const tools: ToolSet = {
    read_file: tool({
      description:
        "Read a UTF-8 file. Returns the entire content up to a cap; for larger files, use grep + head/tail via bash.",
      inputSchema: z.object({
        path: z.string().describe("Path inside the harness root. Absolute or relative."),
      }),
      execute: async ({ path: p }) => {
        const resolved = ensureWithinRoot(p)
        const buf = await readFile(resolved)
        if (buf.byteLength > options.maxReadBytes) {
          return `[truncated: ${buf.byteLength} bytes > ${options.maxReadBytes} cap]\n${buf
            .slice(0, options.maxReadBytes)
            .toString("utf8")}`
        }
        return buf.toString("utf8")
      },
    }),

    write_file: tool({
      description:
        "Write a UTF-8 file inside the harness root, creating parent directories as needed. Overwrites existing content.",
      inputSchema: z.object({
        path: z.string().describe("Path inside the harness root. Absolute or relative."),
        content: z.string().describe("File content."),
      }),
      execute: async ({ path: p, content }) => {
        const resolved = ensureWithinRoot(p)
        await mkdir(path.dirname(resolved), { recursive: true })
        await writeFile(resolved, content, "utf8")
        return `Wrote ${content.length} chars to ${path.relative(options.rootDir, resolved)}`
      },
    }),

    list_dir: tool({
      description: "List a directory non-recursively. Returns entries (files and subdirs).",
      inputSchema: z.object({
        path: z.string().describe("Directory path inside the harness root."),
      }),
      execute: async ({ path: p }) => {
        const resolved = ensureWithinRoot(p)
        const info = await stat(resolved)
        if (!info.isDirectory()) return `Not a directory: ${p}`
        const entries = await readdir(resolved, { withFileTypes: true })
        return entries
          .map((entry) => `${entry.isDirectory() ? "DIR " : "FILE"}  ${entry.name}`)
          .join("\n")
      },
    }),

    glob: tool({
      description:
        "Enumerate files matching a glob pattern (simple ** + * supported). Useful for `candidates/*/meta.json` etc.",
      inputSchema: z.object({
        pattern: z
          .string()
          .describe("Glob pattern relative to the harness root. Supports `*`, `**`, `?`, `[abc]`."),
        cwd: z
          .string()
          .optional()
          .describe("Optional base directory. Defaults to the harness root."),
      }),
      execute: async ({ pattern, cwd }) => {
        const base = cwd ? ensureWithinRoot(cwd) : options.rootDir
        const matches = await simpleGlob(base, pattern, options.rootDir)
        return matches.length ? matches.join("\n") : "(no matches)"
      },
    }),

    grep: tool({
      description: "Substring search across files. Returns matching lines with paths and line numbers.",
      inputSchema: z.object({
        query: z.string().describe("Substring or regex pattern (set `regex: true` to interpret as regex)."),
        cwd: z.string().optional().describe("Optional base directory."),
        regex: z.boolean().optional().describe("Interpret `query` as a regex. Defaults to substring."),
        maxMatches: z
          .number()
          .optional()
          .describe("Cap on returned lines. Default 200."),
      }),
      execute: async ({ query, cwd, regex, maxMatches }) => {
        const base = cwd ? ensureWithinRoot(cwd) : options.rootDir
        return simpleGrep(base, query, options.rootDir, {
          regex: regex ?? false,
          maxMatches: maxMatches ?? 200,
        })
      },
    }),
  }

  if (options.enableBash) {
    tools.bash = tool({
      description:
        "Run a bash command inside the harness root. No network unless your environment allows it. Output is captured. Keep commands focused; prefer typed tools when possible.",
      inputSchema: z.object({
        command: z.string().describe("Bash command line."),
        timeoutMs: z
          .number()
          .optional()
          .describe("Optional timeout in milliseconds. Default 60000."),
      }),
      execute: async ({ command, timeoutMs }) => {
        return runBash(command, options.rootDir, timeoutMs ?? BASH_DEFAULT_TIMEOUT_MS, options.signal)
      },
    })
  }

  return tools
}

async function simpleGlob(base: string, pattern: string, root: string): Promise<string[]> {
  const segments = pattern.split("/")
  const matches: string[] = []
  await walkGlob(base, segments, 0, matches, root)
  return matches
}

async function walkGlob(
  currentDir: string,
  segments: string[],
  index: number,
  matches: string[],
  root: string,
): Promise<void> {
  if (index === segments.length) {
    matches.push(path.relative(root, currentDir))
    return
  }
  const segment = segments[index]
  if (segment === undefined || segment === "") {
    await walkGlob(currentDir, segments, index + 1, matches, root)
    return
  }
  if (segment === "**") {
    // ** matches zero or more directories: recursively enumerate everything
    // and try matching the rest of the pattern at every depth.
    await walkGlob(currentDir, segments, index + 1, matches, root)
    try {
      const entries = await readdir(currentDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        await walkGlob(path.join(currentDir, entry.name), segments, index, matches, root)
      }
    } catch {
      // Ignore unreadable directories.
    }
    return
  }
  const regex = globSegmentToRegex(segment)
  try {
    const entries = await readdir(currentDir, { withFileTypes: true })
    const isLast = index === segments.length - 1
    for (const entry of entries) {
      if (!regex.test(entry.name)) continue
      const childPath = path.join(currentDir, entry.name)
      if (isLast) {
        matches.push(path.relative(root, childPath))
      } else if (entry.isDirectory()) {
        await walkGlob(childPath, segments, index + 1, matches, root)
      }
    }
  } catch {
    // Ignore.
  }
}

function globSegmentToRegex(segment: string): RegExp {
  let pattern = "^"
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] as string
    if (ch === "*") pattern += "[^/]*"
    else if (ch === "?") pattern += "[^/]"
    else if (ch === "[") {
      let j = i + 1
      while (j < segment.length && segment[j] !== "]") j++
      if (j === segment.length) pattern += "\\["
      else {
        pattern += "[" + segment.slice(i + 1, j) + "]"
        i = j
      }
    } else if (/[.+^$|(){}\\]/.test(ch)) pattern += "\\" + ch
    else pattern += ch
  }
  pattern += "$"
  return new RegExp(pattern)
}

interface GrepOptions {
  regex: boolean
  maxMatches: number
}

async function simpleGrep(base: string, query: string, root: string, opts: GrepOptions): Promise<string> {
  const matches: string[] = []
  const re = opts.regex ? new RegExp(query) : null
  const test = (line: string) => (re ? re.test(line) : line.includes(query))
  await walkGrep(base, test, matches, root, opts.maxMatches)
  return matches.length ? matches.join("\n") : "(no matches)"
}

async function walkGrep(
  dir: string,
  test: (line: string) => boolean,
  matches: string[],
  root: string,
  maxMatches: number,
): Promise<void> {
  if (matches.length >= maxMatches) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (matches.length >= maxMatches) return
    if (entry.name.startsWith(".")) continue
    const child = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await walkGrep(child, test, matches, root, maxMatches)
    } else if (entry.isFile()) {
      let buf: Buffer
      try {
        buf = await readFile(child)
      } catch {
        continue
      }
      if (buf.byteLength > 5 * 1024 * 1024) continue // skip huge files
      const lines = buf.toString("utf8").split("\n")
      for (let i = 0; i < lines.length; i++) {
        if (matches.length >= maxMatches) return
        const line = lines[i] as string
        if (test(line)) {
          matches.push(`${path.relative(root, child)}:${i + 1}: ${line}`)
        }
      }
    }
  }
}

async function runBash(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise<string>((resolve) => {
    const proc = spawn("bash", ["-c", command], { cwd, env: { ...process.env, PWD: cwd } })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => {
      proc.kill("SIGKILL")
      stderr += `\n[timed out after ${timeoutMs}ms]`
    }, timeoutMs)
    const onAbort = () => {
      proc.kill("SIGTERM")
    }
    signal?.addEventListener("abort", onAbort)
    proc.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    proc.on("close", (code) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      const out = stdout || "(no stdout)"
      const err = stderr ? `\n--- stderr ---\n${stderr}` : ""
      resolve(`exit=${code ?? -1}\n${out}${err}`)
    })
    proc.on("error", (err) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve(`bash spawn error: ${err.message}`)
    })
  })
}
