# Demos

Two self-contained demos you can run to *see* RLMs and Meta-Harness work.
Both run **offline and deterministically by default** — no API key, no
network — because the value being demonstrated is the machinery (recursive
REPL navigation; propose→evaluate→frontier search), not a particular
model's cleverness. Each one upgrades to live models if you provide a key.

## Setup (one-time)

Prereq: [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install | bash`).

Install dependencies once from the repo root:

```bash
bun install --ignore-scripts
```

`--ignore-scripts` skips an unrelated native build (`tree-sitter-powershell`,
which needs `node-gyp`) that the demos don't use. Without it, a plain
`bun install` may fail on that build; with it, the demos resolve everything
they need (`ai`, `@ai-sdk/*`, `zod`). If you skip this step you'll see
`Cannot find package 'ai'` when running a demo.

## RLM — needle in a haystack

```bash
bun run demo/rlm.ts
```

Builds a ~100k-line corpus (~930k tokens — far too big for any prompt)
with a single "magic number" hidden in the middle, then watches the RLM:

1. **peek** at the context's size/shape in the REPL,
2. **grep** ~100k lines down to the one that matters,
3. **recurse** into a sub-LM to extract just the number,
4. return it via `FINAL_VAR`.

The REPL execution and the recursive sub-LM call are real; only the
"intelligence" deciding each step is a deterministic heuristic offline.

Run against real models instead:

```bash
OPENAI_API_KEY=… RLM_ROOT_MODEL=gpt-5 RLM_SUB_MODEL=gpt-5-mini bun run demo/rlm.ts
```

Knobs: `RLM_LINES` (haystack size).

## Meta-Harness — evolving a classifier

```bash
bun run demo/meta-harness.ts
```

Searches over sentiment-classifier "harnesses". Each iteration the proposer
writes a candidate `harness.js`, and the evaluator **actually imports and
runs it** over a labelled set. Accuracy genuinely climbs (70% → 100%) as
the proposer adds coverage, and you watch the frontier move. At the end it
prints `evolution_summary.jsonl` — the exact filesystem artifact the next
proposer would `grep`.

The demo uses a *scripted* proposer so it runs offline. To drive the same
loop with a real LLM proposer (native AI-SDK or the `claude` CLI), see
[`packages/meta-harness/examples/sentiment-classification.ts`](../packages/meta-harness/examples/sentiment-classification.ts).

Generated candidates/logs land in `demo/.meta-harness-work/` (gitignored);
the demo wipes it at the start of each run.

## How these map to opencode

In an opencode session these same engines are exposed as the
`rlm_complete` and `meta_harness_iterate` tools (see
[`FORK_NOTES.md`](../FORK_NOTES.md)). The demos drive the underlying
packages directly so you can watch them without a full agent loop.
