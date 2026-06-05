/**
 * Frontier computation tests. Pure / no IO.
 */

import { describe, expect, test } from "bun:test"
import { bestPrimary, computeFrontier } from "../src/frontier"
import type { CandidateProposal, EvalResult } from "../src/types"

function proposal(name: string, axis?: string): CandidateProposal {
  return { name, hypothesis: "", axis, files: {} }
}

function result(candidate: string, task: string, primary: number): EvalResult {
  return {
    candidate,
    task,
    score: { primary },
    runtimeSeconds: 0,
  }
}

describe("computeFrontier", () => {
  test("ranks by mean primary across tasks", () => {
    const proposals: Record<string, CandidateProposal> = {
      a: proposal("a"),
      b: proposal("b"),
    }
    const results = {
      a: [result("a", "t1", 0.5), result("a", "t2", 0.7)],
      b: [result("b", "t1", 0.9), result("b", "t2", 0.95)],
    }
    const snap = computeFrontier({ proposals, results, iterations: { a: 1, b: 2 } })
    expect(snap.pareto[0]?.candidate).toBe("b")
    expect(snap.pareto[1]?.candidate).toBe("a")
    expect(snap.pareto[0]?.score.primary).toBeCloseTo(0.925, 3)
  })

  test("tracks per-axis best", () => {
    const proposals: Record<string, CandidateProposal> = {
      a1: proposal("a1", "axisA"),
      a2: proposal("a2", "axisA"),
      b1: proposal("b1", "axisB"),
    }
    const results = {
      a1: [result("a1", "t", 0.4)],
      a2: [result("a2", "t", 0.6)],
      b1: [result("b1", "t", 0.55)],
    }
    const snap = computeFrontier({ proposals, results, iterations: { a1: 1, a2: 1, b1: 1 } })
    expect(snap.perAxis.axisA?.candidate).toBe("a2")
    expect(snap.perAxis.axisB?.candidate).toBe("b1")
  })

  test("aggregates secondary metrics by mean", () => {
    const proposals = { a: proposal("a") }
    const results = {
      a: [
        { candidate: "a", task: "t1", score: { primary: 0.5, metrics: { f1: 0.4 } }, runtimeSeconds: 0 },
        { candidate: "a", task: "t2", score: { primary: 0.6, metrics: { f1: 0.6 } }, runtimeSeconds: 0 },
      ] satisfies EvalResult[],
    }
    const snap = computeFrontier({ proposals, results, iterations: { a: 1 } })
    expect(snap.pareto[0]?.score.metrics?.f1).toBeCloseTo(0.5, 3)
  })

  test("respects topN", () => {
    const proposals: Record<string, CandidateProposal> = {}
    const results: Record<string, EvalResult[]> = {}
    const iterations: Record<string, number> = {}
    for (let i = 0; i < 15; i++) {
      const name = `c${i}`
      proposals[name] = proposal(name)
      results[name] = [result(name, "t", i / 100)]
      iterations[name] = 1
    }
    const snap = computeFrontier({ proposals, results, iterations }, { topN: 5 })
    expect(snap.pareto).toHaveLength(5)
    expect(snap.pareto[0]?.candidate).toBe("c14")
  })

  test("bestPrimary returns 0 when frontier is empty", () => {
    expect(bestPrimary({ pareto: [], perAxis: {} })).toBe(0)
    expect(bestPrimary(null)).toBe(0)
  })
})
