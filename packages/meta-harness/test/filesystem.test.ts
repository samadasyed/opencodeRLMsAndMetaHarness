/**
 * Filesystem-level tests for the Meta-Harness layout. We use a temporary
 * directory per test so there's no cross-contamination.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  appendEvolutionRow,
  countEvolutionRows,
  ensureLayout,
  isWithinRoot,
  listCandidates,
  makeLayout,
  readCandidate,
  readEvolutionSummary,
  readFrontier,
  readPendingEval,
  writeCandidate,
  writeEvalResult,
  writeFrontier,
  writePendingEval,
} from "../src/filesystem"

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function mkRoot() {
  const dir = await mkdtemp(path.join(tmpdir(), "mh-test-"))
  cleanups.push(dir)
  return dir
}

describe("HarnessLayout", () => {
  test("ensureLayout creates the expected directories", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "run1")
    await ensureLayout(layout)
    expect(existsSync(layout.candidatesDir)).toBe(true)
    expect(existsSync(layout.runDir)).toBe(true)
  })

  test("writeCandidate and readCandidate round-trip", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "run1")
    await ensureLayout(layout)
    await writeCandidate(layout, {
      name: "alpha",
      hypothesis: "first try",
      axis: "axis_a",
      files: { "harness.ts": "export const x = 1;\n", "extra/note.md": "hi" },
    })
    const loaded = await readCandidate(layout, "alpha")
    expect(loaded?.name).toBe("alpha")
    expect(loaded?.files["harness.ts"]).toContain("export const x")
    expect(loaded?.axis).toBe("axis_a")
  })

  test("listCandidates only returns directories with meta.json", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "run1")
    await ensureLayout(layout)
    await writeCandidate(layout, { name: "a", hypothesis: "h", files: {} })
    expect(await listCandidates(layout)).toEqual(["a"])
  })

  test("writePendingEval / readPendingEval round-trip without files", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "run1")
    await ensureLayout(layout)
    await writePendingEval(layout, 1, [
      { name: "alpha", hypothesis: "first", files: { "harness.ts": "x" } },
    ])
    const pending = await readPendingEval(layout)
    expect(pending?.iteration).toBe(1)
    expect(pending?.candidates[0]?.name).toBe("alpha")
    // The serialized form strips raw files but keeps the count
    expect((pending?.candidates[0] as { fileCount?: number }).fileCount).toBe(1)
  })

  test("writeEvalResult persists the result JSON and trace log", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "run1")
    await ensureLayout(layout)
    await writeEvalResult(layout, 1, {
      candidate: "alpha",
      task: "val",
      score: { primary: 0.5, metrics: { f1: 0.6 } },
      runtimeSeconds: 1.2,
      trace: "sample trace\nmore trace",
    })
    expect(existsSync(layout.resultPath(1, "alpha", "val"))).toBe(true)
    expect(existsSync(layout.tracePath(1, "alpha", "val"))).toBe(true)
  })

  test("appendEvolutionRow / readEvolutionSummary append in order", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "run1")
    await ensureLayout(layout)
    await appendEvolutionRow(layout, {
      iteration: 1,
      candidate: "a",
      primary: 0.3,
      delta: null,
      outcome: "ok",
    })
    await appendEvolutionRow(layout, {
      iteration: 2,
      candidate: "b",
      primary: 0.5,
      delta: 0.2,
      outcome: "ok",
    })
    const rows = await readEvolutionSummary(layout)
    expect(rows).toHaveLength(2)
    expect(rows[0]?.candidate).toBe("a")
    expect(rows[1]?.candidate).toBe("b")
    expect(await countEvolutionRows(layout)).toBe(2)
  })

  test("writeFrontier / readFrontier round-trip", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "run1")
    await ensureLayout(layout)
    await writeFrontier(layout, {
      pareto: [
        {
          candidate: "x",
          score: { primary: 0.9 },
          perTask: { val: { primary: 0.9 } },
          iteration: 1,
        },
      ],
      perAxis: {},
    })
    const f = await readFrontier(layout)
    expect(f?.pareto[0]?.candidate).toBe("x")
  })

  test("isWithinRoot guards path escapes", async () => {
    const root = await mkRoot()
    expect(isWithinRoot(root, path.join(root, "candidates", "alpha"))).toBe(true)
    expect(isWithinRoot(root, "/etc/passwd")).toBe(false)
    expect(isWithinRoot(root, path.join(root, "..", "outside"))).toBe(false)
  })
})
