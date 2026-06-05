/**
 * Claude Code proposer.
 *
 * Drives the `claude` CLI as a subprocess with `--output-format stream-json`,
 * mirroring the reference Python implementation's `claude_wrapper.py`. We
 * parse the JSON event stream into the same `ProposerOutput` shape the
 * native proposer returns.
 *
 * Requires Claude Code installed on PATH. If you don't have it, use the
 * `nativeProposer` instead.
 */

import { spawn } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildSystemPrompt, buildIterationPrompt } from "./prompts"
import type { Proposer, ProposerInput, ProposerOutput } from "./types"
import { readPendingEval, readCandidate, listCandidates } from "../filesystem"
import type { CandidateProposal } from "../types"

export interface ClaudeCodeProposerOptions {
  /** Path or command name of the claude CLI. Defaults to "claude". */
  claudeBin?: string
  /** Model arg for claude (`--model`). Defaults to "opus". */
  model?: string
  /** Allowed tools list. Defaults to read/write/grep/glob/bash. */
  allowedTools?: string[]
  /** Optional explicit identifier for logs. */
  id?: string
  /** Optional domain string injected into the system prompt. */
  domain?: string
  /** Optional harness specification injected into the system prompt. */
  harnessSpec?: string
  /** Hard per-iteration timeout in seconds. Default: 2400. */
  timeoutSeconds?: number
  /** Optional working directory override. Defaults to the harness root. */
  cwd?: string
  /** Optional --effort value (e.g. "max"). */
  effort?: string
  /** If true, pass --dangerously-skip-permissions. Default true (matching reference). */
  skipPermissions?: boolean
}

const DEFAULT_TOOLS = ["Read", "Glob", "Grep", "Write", "Edit", "Bash"]

export function claudeCodeProposer(opts: ClaudeCodeProposerOptions = {}): Proposer {
  const id = opts.id ?? `claude-code:${opts.model ?? "opus"}`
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
      const prompt = buildIterationPrompt({
        layout: input.layout,
        iteration: input.iteration,
        numTasks: input.numTasks,
        domain: opts.domain,
        notes: input.notes,
      })

      const cwd = opts.cwd ?? input.layout.rootDir
      await mkdir(cwd, { recursive: true })

      const args = buildClaudeArgs({
        bin: opts.claudeBin ?? "claude",
        model: opts.model ?? "opus",
        prompt,
        system,
        allowedTools: opts.allowedTools ?? DEFAULT_TOOLS,
        skipPermissions: opts.skipPermissions ?? true,
        effort: opts.effort,
      })

      const result = await runClaude({
        bin: opts.claudeBin ?? "claude",
        args,
        cwd,
        timeoutMs: (opts.timeoutSeconds ?? input.timeoutSeconds ?? 2400) * 1000,
        signal: input.signal,
      })

      // Persist the raw event log under iterations/<iter>/ for debugging.
      const iterDir = input.layout.iterationDir(input.iteration)
      await mkdir(iterDir, { recursive: true })
      await writeFile(path.join(iterDir, "claude-stdout.jsonl"), result.rawStdout, "utf8")
      if (result.rawStderr) await writeFile(path.join(iterDir, "claude-stderr.log"), result.rawStderr, "utf8")

      const proposals = await discoverProposals(input)
      const elapsed = (Date.now() - start) / 1000
      return {
        proposals,
        thinking: result.assistantText,
        raw: {
          exitCode: result.exitCode,
          events: result.events,
          toolCalls: result.toolCalls,
        },
        usage: {
          inputTokens: result.tokenUsage.input,
          outputTokens: result.tokenUsage.output,
          costUsd: result.costUsd,
          elapsedSeconds: elapsed,
        },
      }
    },
  }
}

interface BuildArgsInput {
  bin: string
  model: string
  prompt: string
  system: string
  allowedTools: string[]
  skipPermissions: boolean
  effort?: string
}

function buildClaudeArgs(input: BuildArgsInput): string[] {
  const args = [
    "-p",
    input.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    input.model,
    "--setting-sources",
    "",
    "--tools",
    input.allowedTools.join(","),
    "--allowedTools",
    ...input.allowedTools,
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--append-system-prompt",
    input.system,
  ]
  if (input.skipPermissions) args.unshift("--dangerously-skip-permissions")
  if (input.effort) args.push("--effort", input.effort)
  return args
}

interface ClaudeRunInput {
  bin: string
  args: string[]
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
}

interface ClaudeRunResult {
  exitCode: number
  rawStdout: string
  rawStderr: string
  events: unknown[]
  toolCalls: Array<{ name: string; input: unknown; output?: string; isError?: boolean; id: string }>
  assistantText: string
  tokenUsage: { input: number; output: number }
  costUsd: number
  sessionId: string
}

function runClaude(input: ClaudeRunInput): Promise<ClaudeRunResult> {
  return new Promise<ClaudeRunResult>((resolve) => {
    const proc = spawn(input.bin, input.args, {
      cwd: input.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let rawStdout = ""
    let rawStderr = ""
    const events: unknown[] = []
    const toolCalls: ClaudeRunResult["toolCalls"] = []
    const toolCallMap = new Map<string, ClaudeRunResult["toolCalls"][number]>()
    const textParts: string[] = []
    let tokenInput = 0
    let tokenOutput = 0
    let costUsd = 0
    let sessionId = ""
    let exitCode = 0

    let stdoutBuffer = ""

    const timer = setTimeout(() => {
      proc.kill("SIGKILL")
      rawStderr += `\n[timed out after ${input.timeoutMs}ms]`
      exitCode = 124
    }, input.timeoutMs)

    const onAbort = () => {
      proc.kill("SIGTERM")
    }
    input.signal?.addEventListener("abort", onAbort)

    proc.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8")
      rawStdout += text
      stdoutBuffer += text
      let idx
      while ((idx = stdoutBuffer.indexOf("\n")) !== -1) {
        const line = stdoutBuffer.slice(0, idx).trim()
        stdoutBuffer = stdoutBuffer.slice(idx + 1)
        if (!line) continue
        try {
          const event = JSON.parse(line) as { type?: string; message?: { content?: unknown[]; usage?: Record<string, number> }; total_cost_usd?: number; session_id?: string }
          events.push(event)
          if (event.type === "assistant" && event.message?.content) {
            for (const block of event.message.content) {
              if (!block || typeof block !== "object") continue
              const typed = block as { type?: string; text?: string; name?: string; id?: string; input?: unknown }
              if (typed.type === "text" && typeof typed.text === "string") {
                textParts.push(typed.text)
              } else if (typed.type === "tool_use" && typed.name && typed.id) {
                const tc = { name: typed.name, input: typed.input, id: typed.id }
                toolCalls.push(tc)
                toolCallMap.set(typed.id, tc)
              }
            }
            if (event.message.usage) {
              tokenInput += Number(event.message.usage.input_tokens ?? 0)
              tokenOutput += Number(event.message.usage.output_tokens ?? 0)
            }
          } else if (event.type === "user" && event.message?.content) {
            for (const block of event.message.content) {
              if (!block || typeof block !== "object") continue
              const typed = block as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }
              if (typed.type === "tool_result" && typed.tool_use_id && toolCallMap.has(typed.tool_use_id)) {
                const tc = toolCallMap.get(typed.tool_use_id)!
                tc.output = typeof typed.content === "string" ? typed.content : JSON.stringify(typed.content)
                tc.isError = typed.is_error ?? false
              }
            }
          } else if (event.type === "result") {
            costUsd = Number(event.total_cost_usd ?? 0)
            sessionId = String(event.session_id ?? "")
          }
        } catch {
          // Ignore unparseable lines.
        }
      }
    })

    proc.stderr.on("data", (chunk: Buffer) => {
      rawStderr += chunk.toString("utf8")
    })

    proc.on("error", (err) => {
      clearTimeout(timer)
      input.signal?.removeEventListener("abort", onAbort)
      rawStderr += `\nspawn error: ${err.message}`
      exitCode = 127
      resolve({
        exitCode,
        rawStdout,
        rawStderr,
        events,
        toolCalls,
        assistantText: textParts.join(""),
        tokenUsage: { input: tokenInput, output: tokenOutput },
        costUsd,
        sessionId,
      })
    })

    proc.on("close", (code) => {
      clearTimeout(timer)
      input.signal?.removeEventListener("abort", onAbort)
      if (exitCode === 0) exitCode = code ?? 0
      resolve({
        exitCode,
        rawStdout,
        rawStderr,
        events,
        toolCalls,
        assistantText: textParts.join(""),
        tokenUsage: { input: tokenInput, output: tokenOutput },
        costUsd,
        sessionId,
      })
    })
  })
}

async function discoverProposals(input: ProposerInput): Promise<CandidateProposal[]> {
  const pending = await readPendingEval(input.layout)
  if (!pending || pending.candidates.length === 0) return []
  const proposals: CandidateProposal[] = []
  for (const announced of pending.candidates) {
    const onDisk = await listCandidates(input.layout)
    if (onDisk.includes(announced.name)) {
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
