/**
 * Filesystem layout helpers.
 *
 * The whole Meta-Harness paradigm hinges on the proposer being able to grep
 * the filesystem for prior candidates. This module owns the canonical paths
 * so the runner, the proposer, and (importantly) the proposer's prompt
 * agree on where everything lives.
 *
 * Default layout under `rootDir`:
 *
 *   <root>/
 *     candidates/
 *       <name>/
 *         <files…>             # the harness sources the proposer wrote
 *         meta.json            # CandidateProposal as serialised JSON
 *     logs/
 *       <run>/
 *         pending_eval.json    # current iteration's proposals
 *         frontier.json        # snapshot of FrontierSnapshot
 *         evolution_summary.jsonl
 *         iterations/<iter>/
 *           propose.txt        # what was sent to the proposer
 *           proposer.json      # proposer's raw response + tool calls
 *         results/<iter>/<candidate>/<task>.json   # EvalResult
 *         traces/<iter>/<candidate>/<task>.log     # raw trace text
 *
 * Why this shape: the reference Python impl uses essentially the same
 * skeleton; keeping it stable means a Python user with a Meta-Harness skill
 * can read these files without re-learning anything.
 */

import { mkdir, readFile, readdir, writeFile, stat } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import type {
  CandidateProposal,
  EvalResult,
  EvolutionRow,
  FrontierSnapshot,
} from "./types"

export interface HarnessLayout {
  readonly rootDir: string
  readonly run: string
  readonly candidatesDir: string
  readonly logsDir: string
  readonly runDir: string
  readonly pendingEvalPath: string
  readonly frontierPath: string
  readonly evolutionSummaryPath: string
  candidateDir(name: string): string
  resultPath(iteration: number, candidate: string, task: string): string
  tracePath(iteration: number, candidate: string, task: string): string
  iterationDir(iteration: number): string
}

export function makeLayout(rootDir: string, run = "default"): HarnessLayout {
  const candidatesDir = path.join(rootDir, "candidates")
  const logsDir = path.join(rootDir, "logs")
  const runDir = path.join(logsDir, run)
  return {
    rootDir,
    run,
    candidatesDir,
    logsDir,
    runDir,
    pendingEvalPath: path.join(runDir, "pending_eval.json"),
    frontierPath: path.join(runDir, "frontier.json"),
    evolutionSummaryPath: path.join(runDir, "evolution_summary.jsonl"),
    candidateDir(name: string) {
      return path.join(candidatesDir, name)
    },
    resultPath(iteration: number, candidate: string, task: string) {
      return path.join(runDir, "results", String(iteration), candidate, `${task}.json`)
    },
    tracePath(iteration: number, candidate: string, task: string) {
      return path.join(runDir, "traces", String(iteration), candidate, `${task}.log`)
    },
    iterationDir(iteration: number) {
      return path.join(runDir, "iterations", String(iteration))
    },
  }
}

/**
 * Create all top-level directories the runner expects. Idempotent.
 */
export async function ensureLayout(layout: HarnessLayout): Promise<void> {
  await Promise.all([
    mkdir(layout.candidatesDir, { recursive: true }),
    mkdir(layout.logsDir, { recursive: true }),
    mkdir(layout.runDir, { recursive: true }),
  ])
}

/**
 * Materialise a candidate proposal to disk: each file lands at its declared
 * relative path under the candidate directory, plus a `meta.json` with the
 * serialised proposal (so the proposer can read its own metadata later).
 */
export async function writeCandidate(layout: HarnessLayout, proposal: CandidateProposal): Promise<string> {
  const dir = layout.candidateDir(proposal.name)
  await mkdir(dir, { recursive: true })
  for (const [rel, contents] of Object.entries(proposal.files)) {
    const dest = path.join(dir, rel)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, contents, "utf8")
  }
  await writeFile(path.join(dir, "meta.json"), JSON.stringify(proposal, null, 2), "utf8")
  return dir
}

/**
 * Load the proposal metadata for a previously-written candidate.
 */
export async function readCandidate(layout: HarnessLayout, name: string): Promise<CandidateProposal | null> {
  const metaPath = path.join(layout.candidateDir(name), "meta.json")
  if (!existsSync(metaPath)) return null
  const raw = await readFile(metaPath, "utf8")
  return JSON.parse(raw) as CandidateProposal
}

/**
 * List candidates currently materialised on disk. Filtered to entries that
 * have a `meta.json` (so half-written ones are skipped).
 */
export async function listCandidates(layout: HarnessLayout): Promise<string[]> {
  if (!existsSync(layout.candidatesDir)) return []
  const entries = await readdir(layout.candidatesDir, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const metaPath = path.join(layout.candidatesDir, entry.name, "meta.json")
    if (existsSync(metaPath)) out.push(entry.name)
  }
  return out
}

/**
 * Write pending_eval.json with the current iteration's proposals. The
 * filename is fixed because the proposer prompt references it.
 */
export async function writePendingEval(
  layout: HarnessLayout,
  iteration: number,
  proposals: CandidateProposal[],
): Promise<void> {
  await mkdir(layout.runDir, { recursive: true })
  await writeFile(
    layout.pendingEvalPath,
    JSON.stringify({ iteration, candidates: proposals.map(serializeProposalForJson) }, null, 2),
    "utf8",
  )
}

function serializeProposalForJson(p: CandidateProposal): Omit<CandidateProposal, "files"> & { fileCount: number } {
  // Strip raw file contents from pending_eval.json — the contents already live
  // on disk under candidates/<name>/, so duplicating them here would bloat
  // the file. The proposer reads source via Read/Glob.
  const { files, ...rest } = p
  return { ...rest, fileCount: Object.keys(files).length }
}

export async function readPendingEval(layout: HarnessLayout): Promise<{
  iteration: number
  candidates: Omit<CandidateProposal, "files">[]
} | null> {
  if (!existsSync(layout.pendingEvalPath)) return null
  const raw = await readFile(layout.pendingEvalPath, "utf8")
  return JSON.parse(raw) as {
    iteration: number
    candidates: Omit<CandidateProposal, "files">[]
  }
}

/**
 * Persist an EvalResult next to its candidate, plus an optional raw trace
 * file for the proposer to grep. The trace is what makes Meta-Harness's
 * filesystem-grounded loop work: the proposer learns from concrete failure
 * modes by reading these logs in subsequent iterations.
 */
export async function writeEvalResult(
  layout: HarnessLayout,
  iteration: number,
  result: EvalResult,
): Promise<void> {
  const resultPath = layout.resultPath(iteration, result.candidate, result.task)
  const tracePath = layout.tracePath(iteration, result.candidate, result.task)
  await mkdir(path.dirname(resultPath), { recursive: true })
  await mkdir(path.dirname(tracePath), { recursive: true })
  const stored: EvalResult = { ...result, trace: undefined }
  await writeFile(resultPath, JSON.stringify(stored, null, 2), "utf8")
  if (result.trace) await writeFile(tracePath, result.trace, "utf8")
}

/**
 * Append one row to evolution_summary.jsonl. Newline-delimited JSON so the
 * proposer can `tail` / `wc -l` it during diagnosis.
 */
export async function appendEvolutionRow(layout: HarnessLayout, row: EvolutionRow): Promise<void> {
  await mkdir(layout.runDir, { recursive: true })
  const line = JSON.stringify(row) + "\n"
  if (!existsSync(layout.evolutionSummaryPath)) {
    await writeFile(layout.evolutionSummaryPath, line, "utf8")
    return
  }
  const current = await readFile(layout.evolutionSummaryPath, "utf8")
  await writeFile(layout.evolutionSummaryPath, current + line, "utf8")
}

/**
 * Read every row in evolution_summary.jsonl. Used both by the runner (for
 * frontier recomputation) and by the proposer (for context).
 */
export async function readEvolutionSummary(layout: HarnessLayout): Promise<EvolutionRow[]> {
  if (!existsSync(layout.evolutionSummaryPath)) return []
  const raw = await readFile(layout.evolutionSummaryPath, "utf8")
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EvolutionRow)
}

/** Atomic-ish frontier write. We use a tmp-then-rename pattern to avoid
 * tearing the file under interleaved reads from the proposer. */
export async function writeFrontier(layout: HarnessLayout, snapshot: FrontierSnapshot): Promise<void> {
  await mkdir(layout.runDir, { recursive: true })
  const tmp = layout.frontierPath + ".tmp"
  await writeFile(tmp, JSON.stringify(snapshot, null, 2), "utf8")
  // Node's rename is atomic on same-fs, which is what we have.
  const { rename } = await import("node:fs/promises")
  await rename(tmp, layout.frontierPath)
}

export async function readFrontier(layout: HarnessLayout): Promise<FrontierSnapshot | null> {
  if (!existsSync(layout.frontierPath)) return null
  const raw = await readFile(layout.frontierPath, "utf8")
  return JSON.parse(raw) as FrontierSnapshot
}

/**
 * The proposer prompt explicitly mentions "iterations/<iter>/propose.txt"
 * (the rendered input) and "proposer.json" (the structured output) so it
 * can reconstruct what was asked of prior proposers. This helper keeps the
 * paths consistent.
 */
export async function writeProposerIO(
  layout: HarnessLayout,
  iteration: number,
  io: { prompt: string; response: unknown },
): Promise<void> {
  const dir = layout.iterationDir(iteration)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, "propose.txt"), io.prompt, "utf8")
  await writeFile(path.join(dir, "proposer.json"), JSON.stringify(io.response, null, 2), "utf8")
}

/**
 * Best-effort check that a path is safely inside the harness root. The
 * native proposer uses this to refuse Read/Write outside of `rootDir`.
 */
export function isWithinRoot(rootDir: string, p: string): boolean {
  const resolved = path.resolve(p)
  const root = path.resolve(rootDir)
  return resolved === root || resolved.startsWith(root + path.sep)
}

/**
 * `wc -l`-style count of rows in evolution_summary.jsonl. Faster than
 * parsing the whole file when the proposer just wants a count.
 */
export async function countEvolutionRows(layout: HarnessLayout): Promise<number> {
  if (!existsSync(layout.evolutionSummaryPath)) return 0
  const info = await stat(layout.evolutionSummaryPath)
  if (info.size === 0) return 0
  const raw = await readFile(layout.evolutionSummaryPath, "utf8")
  return raw.split("\n").filter((line) => line.trim().length > 0).length
}
