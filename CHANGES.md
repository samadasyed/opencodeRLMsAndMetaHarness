# Summary of Changes — RLMs + Meta-Harness for opencode

This document summarizes everything added to this fork of
[`sst/opencode`](https://github.com/sst/opencode). The work adds two
research primitives — **Recursive Language Models (RLMs)** and
**Meta-Harness** — as standalone TypeScript packages, wires each into the
opencode agent as a first-class tool, and ships runnable demos.

- **Base commit:** `b01eb22b2` (upstream opencode `dev`)
- **Feature commits:** `d43f38a7a` (RLM + Meta-Harness), `0db036c1f` (demos)
- **Totals:** 50 files, ~6,000 insertions, **0 modifications to existing
  opencode behavior** beyond the tool-registry wiring (additive only)
- **Tests:** 47 new hermetic tests (no network), all passing; full
  `bun typecheck` across all 24 workspaces is green
- **Pushed to:** `git@github.com:samadasyed/opencodewithRLMs.git` (`main`)

---

## 1. `packages/rlm` — Recursive Language Models

A TypeScript port of [`alexzhang13/rlm-minimal`](https://github.com/alexzhang13/rlm-minimal),
implementing the inference strategy from
[Recursive Language Models (Zhang, 2025)](https://alexzhang13.github.io/blog/2025/rlm/).
The root model reasons over an arbitrarily large corpus through a REPL
instead of stuffing it into a prompt.

| File | Purpose |
| --- | --- |
| `src/rlm.ts` | Main loop: iterate the root LM, run its `repl` blocks, stop on `FINAL`/`FINAL_VAR`. Port of `RLM_REPL`. |
| `src/repl.ts` | In-process JavaScript REPL (Node `vm`): binds `context`, `sub_llm`/`llm_query`, `print`, `FINAL_VAR`. |
| `src/python-repl.ts` | Alternate `python3`-subprocess REPL backend (line-JSON protocol) for parity with the paper. |
| `src/prompts.ts` | System + per-iteration prompts, ported faithfully (with JS-flavored examples + a persistence rule). |
| `src/llm-client.ts` | Provider-agnostic client wrapper (`aiSdkClient`, `openaiClient`, `anthropicClient`, `mockClient`). |
| `src/utils.ts` | Parsers: `findCodeBlocks`, `findFinalAnswer`, output truncation/formatting. |
| `src/demo-client.ts` | Deterministic heuristic clients that drive the real loop offline (used by the demo). |
| `src/cli.ts`, `bin/rlm` | Standalone CLI (`--query`, `--file`/`--stdin`, `--root`/`--sub`, `--flavor`). |
| `examples/niah.ts` | Needle-in-a-haystack example. |
| `test/*.test.ts` | 30 tests: parsers, JS REPL, end-to-end loop with mock + demo clients. |

**Key behaviors:** recursive `sub_llm` calls (optionally a cheaper model
than the root), `FINAL(...)` / `FINAL_VAR(name)` termination, REPL output
truncation so the root context grows slowly. JS REPL persistence rule
(`globalThis`/`var` survive across blocks) documented in the prompt so real
models behave correctly.

## 2. `packages/meta-harness` — End-to-End Harness Optimization

A TypeScript port of [`stanford-iris-lab/meta-harness`](https://github.com/stanford-iris-lab/meta-harness),
implementing the filesystem-grounded search loop from
[Meta-Harness (Lee et al., 2026)](https://yoonholee.com/meta-harness/). It
optimizes the *harness* (prompts, retrieval, memory, completion checks)
around a fixed base model.

| File | Purpose |
| --- | --- |
| `src/runner.ts` | The search loop: propose → validate → evaluate (parallel) → append summary → recompute frontier; optional held-out pass; resumes iteration numbering. |
| `src/filesystem.ts` | Canonical on-disk layout (`candidates/`, `logs/<run>/`, `evolution_summary.jsonl`, `frontier.json`, raw traces) that the proposer greps. |
| `src/frontier.ts` | Pareto + per-axis frontier tracking. |
| `src/types.ts` | `Evaluator`, `CandidateProposal`, `EvalResult`, `Task`, etc. — the pluggable scoring interface. |
| `src/proposer/native.ts` | AI-SDK proposer: a tool-calling agent with `read_file`/`write_file`/`list_dir`/`glob`/`grep`/`bash`, sandboxed to the harness root. |
| `src/proposer/claude-code.ts` | Subprocesses the `claude` CLI (`--output-format stream-json`), matching the reference Python wrapper. |
| `src/proposer/prompts.ts` | Proposer system/iteration prompts citing exact filesystem paths so it greps raw traces, not summaries. |
| `src/cli.ts`, `bin/meta-harness` | CLI with a `--smoke` mode (stub evaluator) for an end-to-end dry run. |
| `examples/sentiment-classification.ts` | LLM-proposer example on a real tiny task. |
| `test/*.test.ts` | 17 tests: filesystem round-trips, frontier math, runner with scripted proposer/evaluator. |

**Key behaviors:** the proposer reads the *full* prior-candidate history
(source + scores + raw traces) from the filesystem rather than a compressed
summary — the central Meta-Harness insight. Evaluators are user-supplied
(scoring is domain-specific).

## 3. opencode integration

Two built-in tools registered in `packages/opencode/src/tool/registry.ts`:

| Tool id | Source | What it does |
| --- | --- | --- |
| `rlm_complete` | `tool/rlm.ts` (+ `rlm.txt`) | Run an RLM over a huge corpus (`context` or `contextPath`); returns only the final answer, keeping the agent's context clean. Params: `query`, `context`/`contextPath`, `rootModel`, `subModel`, `flavor`, `maxIterations`. |
| `meta_harness_iterate` | `tool/meta_harness.ts` (+ `meta_harness.txt`) | Run N search iterations against a user-supplied evaluator module; returns a structured frontier summary. Params: `rootDir`, `run`, `iterations`, `evaluatorPath`, `provider`, `model`, `domain`, `harnessSpec`, `finalHeldOut`. |

Both are gated by opencode's permission system (`permission: "rlm"` /
`"meta_harness"`) and stream only structured results back — intermediate
REPL/proposer chatter stays on disk. `packages/opencode/package.json` adds
the two workspace deps; `test/tool/registry.test.ts` asserts both tools are
exposed.

## 4. Runnable demos (`demo/`)

Narrated, **offline-deterministic** demos (no API key; upgrade to live
models via `OPENAI_API_KEY`):

- **`bun run demo/rlm.ts`** — finds a magic number hidden in a ~930k-token
  haystack: peek → grep → recurse into a sub-LM → `FINAL_VAR`. Verified
  output: correct answer in 4 iterations / 1 sub-call.
- **`bun run demo/meta-harness.ts`** — evolves a sentiment classifier; the
  evaluator really imports and runs each generated harness. Verified
  output: accuracy climbs **70% → 100%**, then prints
  `evolution_summary.jsonl`.

## 5. Docs

- `FORK_NOTES.md` — narrative overview of the fork.
- `CHANGES.md` — this file.
- `packages/rlm/README.md`, `packages/meta-harness/README.md`, `demo/README.md` — per-area usage.

---

## How to verify

```bash
# install bun if needed: curl -fsSL https://bun.sh/install | bash

# run the demos (offline, no key)
bun run demo/rlm.ts
bun run demo/meta-harness.ts

# tests
cd packages/rlm && bun test            # 30 pass
cd packages/meta-harness && bun test   # 17 pass
cd packages/opencode && bun test test/tool/registry.test.ts   # incl. new-tools assertion
```

## Honest scope notes

- **Additive only.** No existing opencode behavior was changed besides
  registering the two tools.
- **Demos are deterministic.** They prove the *mechanism* end-to-end
  (real REPL execution, real candidate-code evaluation), not live-model
  quality. The live-model paths are wired but were not run (no key /
  billable).
- **Meta-Harness needs an evaluator.** `meta_harness_iterate` requires a
  user-supplied `evaluatorPath`; scoring a harness is inherently
  domain-specific.
- **Tool invocation depends on the agent.** The tools are registered and
  described, but the main opencode agent chooses when to call them; that
  selection wasn't tuned against a live model.
- **Permissions use new keys** (`rlm`, `meta_harness`) that fall through to
  opencode's default prompting; no custom permission UI/config rules were
  added.

## References

- RLM: <https://alexzhang13.github.io/blog/2025/rlm/> · <https://github.com/alexzhang13/rlm-minimal>
- Meta-Harness: <https://yoonholee.com/meta-harness/> · <https://github.com/stanford-iris-lab/meta-harness>
