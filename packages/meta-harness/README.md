# @opencode-ai/meta-harness — End-to-End Harness Optimization

This package implements **Meta-Harness**, an agentic search loop that
optimizes the *harness* — system prompts, tool definitions, completion
checks, retrieval policies — that wraps a fixed base model. It is a
faithful TypeScript port of the paradigm introduced in Yoonho Lee et al.,
*"Meta-Harness: End-to-End Optimization of Model Harnesses"* (2026), and
mirrors the directory layout of the reference Python implementation at
[stanford-iris-lab/meta-harness](https://github.com/stanford-iris-lab/meta-harness).

The headline idea: instead of compressing prior optimization steps into
short summaries (as TextGrad / OPRO do), Meta-Harness writes them to a
filesystem and gives the proposer agent ordinary tools — `grep`, `cat`,
`glob` — to read the raw evidence. That gives the proposer ~10 million
tokens of effective diagnostic context per step.

## What's in the box

- A **filesystem layout** (`makeLayout`) that holds candidates and per-task
  evaluation traces under a stable directory tree.
- A **frontier tracker** that maintains a top-N pareto + per-axis best.
- Two **proposer backends**:
  - `nativeProposer` — uses the Vercel AI SDK to drive a tool-calling loop
    against any LanguageModel (OpenAI, Anthropic, …). Tools are
    `read_file`, `write_file`, `list_dir`, `glob`, `grep`, and an optional
    `bash`.
  - `claudeCodeProposer` — subprocesses the `claude` CLI exactly the way
    the reference Python code does (`--output-format stream-json`,
    parses tool calls and token usage).
- A pluggable **Evaluator** interface — you supply a `tasks()` + `evaluate()`
  pair, and the runner takes care of validation, parallel execution,
  logging, and frontier updates.
- The main **`runSearch`** loop, plus a thin **CLI** and a **smoke
  evaluator** for sanity checks.

## Layout

```
<rootDir>/
  candidates/
    <name>/
      <files…>          # harness sources written by the proposer
      meta.json         # serialized CandidateProposal
  logs/
    <run>/
      pending_eval.json # current iteration's proposals
      frontier.json     # FrontierSnapshot
      evolution_summary.jsonl
      iterations/<n>/   # propose.txt, proposer.json, claude-stdout.jsonl
      results/<n>/<cand>/<task>.json
      traces/<n>/<cand>/<task>.log
```

This is *the* filesystem the proposer agent reads. The prompt explicitly
references these paths so the agent learns to do `grep` and `cat` rather
than ask for a summary.

## Quick start (native proposer)

```ts
import { openai } from "@ai-sdk/openai"
import {
  makeLayout,
  nativeProposer,
  runSearch,
  type Evaluator,
} from "@opencode-ai/meta-harness"

const layout = makeLayout("./work", "run1")

const proposer = nativeProposer({
  model: openai("gpt-4o-mini"),
  domain: "text classification",
  harnessSpec: "Each candidate exports `async predict(input: string): Promise<string>`.",
})

const evaluator: Evaluator = {
  tasks: () => [{ name: "val" }, { name: "test", heldOut: true }],
  async evaluate(candidateDir, task) {
    // import the candidate's harness.ts, run predict() on your eval set, return score
    // …
  },
}

const result = await runSearch({
  layout,
  proposer,
  evaluator,
  iterations: 5,
  finalHeldOut: true,
})

for (const entry of result.finalFrontier.pareto.slice(0, 3)) {
  console.log(entry.candidate, entry.score.primary)
}
```

## Quick start (Claude Code proposer)

```ts
import { claudeCodeProposer } from "@opencode-ai/meta-harness/proposer/claude-code"

const proposer = claudeCodeProposer({
  model: "opus",
  effort: "max",
  timeoutSeconds: 2400,
})
```

This shells out to the `claude` CLI exactly the way the reference
Python implementation does. It expects `claude` on PATH and (matching
the reference) passes `--dangerously-skip-permissions`.

## Sentiment example

A runnable demo lives under `packages/meta-harness/examples/sentiment-classification.ts`.
It seeds a deliberately weak keyword baseline, asks the proposer to do
better, and reports the frontier.

```bash
OPENAI_API_KEY=… bun run packages/meta-harness/examples/sentiment-classification.ts
```

## CLI

```bash
# smoke-test the loop end to end (uses a stub evaluator, no model calls)
bun run packages/meta-harness/src/cli.ts \
  --smoke --root ./work --run smoke --iterations 2 --verbose

# real run: point to your own evaluator module
bun run packages/meta-harness/src/cli.ts \
  --root ./work --run my-run --iterations 5 \
  --provider openai --model gpt-4o-mini \
  --evaluator ./my-evaluator.ts --verbose
```

## opencode integration

The `meta_harness_iterate` tool defined in
`packages/opencode/src/tool/meta_harness.ts` exposes a single-iteration
form of the loop so opencode agents can drive an in-flight harness search
without leaving the chat.

## References

- Paper / blog: <https://yoonholee.com/meta-harness/>
- Reference impl: <https://github.com/stanford-iris-lab/meta-harness>
- Paper PDF: <https://yoonholee.com/meta-harness/paper.pdf>

## Tests

```bash
bun test packages/meta-harness/test
```

These tests are hermetic — they use scripted proposers and deterministic
evaluators, so no network or LLM access is required.
