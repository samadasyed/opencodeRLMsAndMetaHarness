/**
 * Runner integration test using an in-memory proposer + evaluator. No
 * network calls; the "proposer" just hands back a hand-crafted list of
 * candidates each iteration, and the evaluator returns deterministic
 * scores. We verify that the loop:
 *
 *   - materialises proposals to disk
 *   - appends evolution_summary rows
 *   - publishes a frontier
 *   - resumes iteration numbering when re-invoked
 */

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { existsSync } from "node:fs"
import {
  makeLayout,
  runSearch,
  type Proposer,
  type Evaluator,
  type Task,
  type EvalResult,
  type ProposerOutput,
  writeCandidate,
} from "../src/index"
import { writePendingEval } from "../src/filesystem"

const cleanups: string[] = []
afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function mkRoot() {
  const dir = await mkdtemp(path.join(tmpdir(), "mh-runner-"))
  cleanups.push(dir)
  return dir
}

function scriptedProposer(scripts: Array<Array<{ name: string; primary: number; axis?: string }>>): Proposer {
  let i = 0
  return {
    id: "scripted",
    async propose(input): Promise<ProposerOutput> {
      const slate = scripts[i++] ?? []
      const proposals = slate.map((s) => ({
        name: s.name,
        hypothesis: `it${input.iteration}: ${s.name}`,
        axis: s.axis,
        files: {
          "harness.ts": `// ${s.name}\nexport const SCORE = ${s.primary};\n`,
        },
      }))
      for (const p of proposals) {
        await writeCandidate(input.layout, p)
      }
      await writePendingEval(input.layout, input.iteration, proposals)
      return {
        proposals,
        thinking: `Proposing ${proposals.length} candidates for iteration ${input.iteration}.`,
        raw: { scripted: true },
        usage: { elapsedSeconds: 0.01 },
      }
    },
  }
}

function deterministicEvaluator(scoreFor: Map<string, number>): Evaluator {
  const tasks: Task[] = [
    { name: "train" },
    { name: "val" },
    { name: "test", heldOut: true },
  ]
  return {
    tasks: () => tasks,
    async validate(_dir, candidate) {
      return scoreFor.has(candidate.name) ? null : `unknown candidate ${candidate.name}`
    },
    async evaluate(candidateDir, task): Promise<EvalResult> {
      const harness = path.join(candidateDir, "harness.ts")
      const src = await readFile(harness, "utf8")
      const match = src.match(/SCORE = ([\d.]+)/)
      const primary = match ? Number(match[1]) : 0
      const noise = (task.name === "val" ? 0.02 : task.name === "test" ? 0.05 : 0)
      const score = Math.max(0, Math.min(1, primary + noise))
      return {
        candidate: "(filled)",
        task: task.name,
        score: { primary: score },
        runtimeSeconds: 0.001,
        trace: `task=${task.name} primary=${primary} score=${score}`,
      }
    },
  }
}

describe("runSearch", () => {
  test("two iterations: writes summary, frontier, candidates", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "r1")
    const proposer = scriptedProposer([
      [
        { name: "iter1-a", primary: 0.3, axis: "A" },
        { name: "iter1-b", primary: 0.6, axis: "B" },
      ],
      [{ name: "iter2-a", primary: 0.8, axis: "A" }],
    ])
    const evaluator = deterministicEvaluator(
      new Map([
        ["iter1-a", 0.3],
        ["iter1-b", 0.6],
        ["iter2-a", 0.8],
      ]),
    )

    const result = await runSearch({ layout, proposer, evaluator, iterations: 2 })
    expect(result.iterations).toHaveLength(2)
    expect(result.finalFrontier.pareto[0]?.candidate).toBe("iter2-a")

    expect(existsSync(layout.evolutionSummaryPath)).toBe(true)
    expect(existsSync(layout.frontierPath)).toBe(true)
    expect(existsSync(layout.candidateDir("iter1-a"))).toBe(true)
    expect(existsSync(layout.candidateDir("iter2-a"))).toBe(true)
  })

  test("respects validate() and skips invalid candidates", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "r2")
    const proposer = scriptedProposer([
      [
        { name: "good", primary: 0.7 },
        { name: "bad", primary: 0.9 },
      ],
    ])
    const evaluator: Evaluator = {
      tasks: () => [{ name: "val" }],
      async validate(_dir, candidate) {
        return candidate.name === "bad" ? "deliberate fail" : null
      },
      async evaluate(_dir, task) {
        return {
          candidate: "(filled)",
          task: task.name,
          score: { primary: 0.7 },
          runtimeSeconds: 0,
        }
      },
    }

    const result = await runSearch({ layout, proposer, evaluator, iterations: 1 })
    expect(result.iterations[0]?.evaluated).toBe(1)
    expect(result.finalFrontier.pareto.find((e) => e.candidate === "bad")).toBeUndefined()
  })

  test("resumes iteration numbering when called twice", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "r3")
    const evaluator = deterministicEvaluator(new Map([["a", 0.5], ["b", 0.6]]))
    const proposer1 = scriptedProposer([[{ name: "a", primary: 0.5 }]])
    const proposer2 = scriptedProposer([[{ name: "b", primary: 0.6 }]])

    const first = await runSearch({ layout, proposer: proposer1, evaluator, iterations: 1 })
    const second = await runSearch({ layout, proposer: proposer2, evaluator, iterations: 1 })
    expect(first.iterations[0]?.iteration).toBe(1)
    expect(second.iterations[0]?.iteration).toBe(2)
  })

  test("finalHeldOut runs held-out tasks for survivors only", async () => {
    const root = await mkRoot()
    const layout = makeLayout(root, "r4")
    const proposer = scriptedProposer([
      [
        { name: "winner", primary: 0.95 },
        { name: "loser", primary: 0.2 },
      ],
    ])
    const evaluator = deterministicEvaluator(new Map([["winner", 0.95], ["loser", 0.2]]))
    const result = await runSearch({
      layout,
      proposer,
      evaluator,
      iterations: 1,
      finalHeldOut: true,
    })
    expect(result.heldOutResults.length).toBeGreaterThan(0)
    expect(result.heldOutResults.every((r) => r.task === "test")).toBe(true)
  })
})
