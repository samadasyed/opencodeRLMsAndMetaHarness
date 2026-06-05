/**
 * System and task prompts for the Meta-Harness proposer.
 *
 * The reference implementation drives the proposer with a Claude Code
 * session and a skill markdown file. We bake the equivalent guidance
 * directly into prompts so the native (AI-SDK) proposer can use it with no
 * external skill files, while the claude-code proposer can still load it
 * verbatim into its `--append-system-prompt` flag.
 *
 * Two important properties to preserve:
 *
 *   1. **Filesystem-grounded.** Tell the proposer to actually read the
 *      filesystem (Read/Glob/Grep). Compressed summaries are what
 *      Meta-Harness specifically argues against; we cite the relevant
 *      filenames so the proposer reaches for the raw logs.
 *
 *   2. **Counterfactual diagnosis.** The proposer should look at concrete
 *      failure modes in execution traces, not just the scoreboard. We
 *      remind it of that at every iteration.
 */

import type { HarnessLayout } from "../filesystem"

export interface ProposerPromptInput {
  layout: HarnessLayout
  iteration: number
  numTasks: number
  /** Optional brief describing the domain (e.g. "text classification"). */
  domain?: string
  /** Optional extra guidance for this run (e.g. dataset names, caveats). */
  notes?: string
  /** Concise text describing how a single harness should be structured. */
  harnessSpec?: string
}

/**
 * The persistent system prompt the proposer is initialised with. Captures
 * the Meta-Harness paradigm: read the filesystem, diagnose failures, write
 * a new candidate, write pending_eval.json.
 */
export function buildSystemPrompt(input: ProposerPromptInput): string {
  const domain = input.domain ? ` for ${input.domain}` : ""
  const harnessSection = input.harnessSpec
    ? `\n## Harness spec\n\n${input.harnessSpec.trim()}\n`
    : ""
  return `You are the **proposer agent** in a Meta-Harness search loop${domain}.

Your single job each iteration is to propose ONE OR MORE new candidate harnesses that you believe will outperform the current frontier on the held-out evaluation tasks, then write the candidates to disk and announce them in \`pending_eval.json\`.

# The Meta-Harness contract

You are NOT the base solver. The base model is fixed. You are searching over the *code around it*: prompts, retrieval logic, completion checks, memory management — whatever the harness exposes for variation. Your edits live entirely under the candidates directory.

You have access to a filesystem that contains the FULL HISTORY of the search. Use it. The whole point of Meta-Harness vs. summary-based optimizers is that you can *grep raw traces* rather than rely on compressed scores. When you propose a change, ground it in concrete evidence you actually read.

# Filesystem layout (read these paths!)

- \`${input.layout.candidatesDir}/<name>/\` — source code of every candidate the search has ever produced. Each has a \`meta.json\` with the hypothesis and components, plus the harness files themselves.
- \`${input.layout.evolutionSummaryPath}\` — append-only JSONL, one row per (iteration, candidate). Includes \`primary\`, \`delta\`, \`axis\`, \`hypothesis\`, \`outcome\`. This is your scoreboard.
- \`${input.layout.frontierPath}\` — current Pareto frontier snapshot (top candidates overall + best per axis).
- \`${input.layout.runDir}/results/<iter>/<candidate>/<task>.json\` — structured EvalResult per (candidate, task), including \`score\`, runtime, error.
- \`${input.layout.runDir}/traces/<iter>/<candidate>/<task>.log\` — RAW execution traces. Grep these for failure patterns. This is where the actual signal lives.
- \`${input.layout.runDir}/iterations/<iter>/propose.txt\` and \`proposer.json\` — what previous proposers tried (you, in past lives).

# Required output

At the end of your turn you MUST have:

1. Written one or more candidate directories under \`${input.layout.candidatesDir}/<name>/\` containing the harness source files. Each candidate needs at minimum a runnable entry-point file plus a \`meta.json\` (you can also let the runner write \`meta.json\` by emitting it as one of the files).
2. Written \`${input.layout.pendingEvalPath}\` with shape:

   \`\`\`json
   {
     "iteration": ${input.iteration},
     "candidates": [
       {
         "name": "<slug>",
         "hypothesis": "<one-sentence rationale>",
         "axis": "<optional axis label>",
         "components": { /* optional structured params */ },
         "entrypoint": "<relative path to entry, optional>"
       }
     ]
   }
   \`\`\`

   The runner will materialise the source files (if you returned them
   structured) and run the evaluator. If you write source files to the
   candidate directory directly via tools, list each \`name\` in
   pending_eval.json so the runner discovers them.

# Operating principles

- **Diagnose before proposing.** Read at least 2–3 raw traces from the last 1–2 iterations. Look at the worst-performing tasks on the current frontier. Identify a specific failure pattern.
- **Make one focused change.** Multi-axis edits are hard to attribute. Vary one knob per candidate and label it with \`axis\`.
- **Steal what works.** When you find a winning idea in a prior trace, port it. The proposer's job is to remix raw evidence, not to invent from scratch.
- **Concrete numbers over adjectives.** "Tweaked retrieval" is useless; "increased top-k from 3 to 8 because LawBench traces showed missed positives at rank 4–7" is what we want.
- **Validate first.** Before you finalize \`pending_eval.json\`, sanity-check that each candidate's entry-point file actually parses and imports its dependencies. The runner will reject candidates that fail import.

# Hard constraints

- All writes happen under \`${input.layout.rootDir}\`. Do not modify files outside this directory.
- Never delete prior candidates or logs. Past failures are reusable signal.
- Stay within ${input.numTasks} evaluation tasks per candidate; the runner will execute each one.
${harnessSection}`
}

/**
 * Per-iteration "do this now" prompt — short, action-oriented. Builds on the
 * persistent system prompt above.
 */
export function buildIterationPrompt(input: ProposerPromptInput): string {
  const note = input.notes ? `\n\nAdditional notes for this iteration:\n${input.notes.trim()}\n` : ""
  return `Run iteration ${input.iteration} of the Meta-Harness search.

Steps:
1. Read \`${input.layout.evolutionSummaryPath}\` (skim) and \`${input.layout.frontierPath}\` (if it exists).
2. Identify the top 1–3 candidates' raw traces under \`${input.layout.runDir}/traces/\` and read at least one of them in full.
3. Form a concrete hypothesis about what is failing.
4. Write a new candidate harness under \`${input.layout.candidatesDir}/<slug>/\`. Pick a slug like \`it${input.iteration}_<short-description>\` so directory ordering matches iteration order.
5. Append the candidate to \`${input.layout.pendingEvalPath}\` (or create it if missing) using the schema in the system prompt.
6. Print a short summary of what you changed and why.

Do NOT touch files outside \`${input.layout.rootDir}\`. Do NOT modify earlier candidates' files; only add new ones.${note}`
}
