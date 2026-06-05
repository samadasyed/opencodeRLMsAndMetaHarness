# opencode + RLMs + Meta-Harness — Fork Notes

This fork extends [sst/opencode](https://github.com/sst/opencode) with two
new research-grade primitives, plumbed into the opencode agent loop as
first-class tools and shipped as standalone TypeScript packages that you
can also use independently.

## What's new

### 1. Recursive Language Models (RLMs) — `packages/rlm`

A TypeScript port of [`alexzhang13/rlm-minimal`](https://github.com/alexzhang13/rlm-minimal),
implementing the inference-time decomposition strategy from
[Recursive Language Models (Zhang, 2025)](https://alexzhang13.github.io/blog/2025/rlm/).

- The root LM operates inside a **REPL environment** with the corpus
  bound to a `context` variable and a `sub_llm` function for recursive
  sub-LM calls.
- Final answers are emitted via `FINAL(...)` or `FINAL_VAR(name)` markers.
- Two REPL backends: a Node `vm` (JavaScript) sandbox by default, and a
  `python3` subprocess driver for parity with the paper's experiments.
- Works with any AI SDK provider (OpenAI, Anthropic, …). Pass any
  `LanguageModel` instance as the root or sub client.

Read more: [`packages/rlm/README.md`](packages/rlm/README.md).

### 2. Meta-Harness — `packages/meta-harness`

A TypeScript port of the search loop from
[stanford-iris-lab/meta-harness](https://github.com/stanford-iris-lab/meta-harness),
which optimizes the *harness* (prompts, tool definitions, retrieval logic)
around a fixed base model — see [Meta-Harness (Lee et al., 2026)](https://yoonholee.com/meta-harness/).

- A pluggable **Evaluator** interface lets you supply domain-specific
  scoring (text classification, math, terminal-bench, …).
- Two **proposer backends**:
  - `nativeProposer` drives any AI SDK `LanguageModel` with a small tool
    set (`read_file`, `write_file`, `glob`, `grep`, `bash`).
  - `claudeCodeProposer` subprocesses the `claude` CLI exactly like the
    reference Python implementation.
- A canonical **filesystem layout** (`candidates/`, `logs/<run>/`,
  `evolution_summary.jsonl`, `frontier.json`, raw traces) so the
  proposer can `grep` its own history — the core insight of the paper.

Read more: [`packages/meta-harness/README.md`](packages/meta-harness/README.md).

### 3. opencode tool integration

Two new tools are registered in `packages/opencode/src/tool/registry.ts`:

| Tool id                | Source                                              | Purpose                                                                  |
| ---------------------- | --------------------------------------------------- | ------------------------------------------------------------------------ |
| `rlm_complete`         | `packages/opencode/src/tool/rlm.ts`                 | Run an RLM over a huge corpus without dragging it into the agent's ctx.  |
| `meta_harness_iterate` | `packages/opencode/src/tool/meta_harness.ts`        | Run N Meta-Harness iterations against a user-supplied evaluator module.  |

Both tools are guarded by opencode's permission system (`permission: "rlm"`
and `permission: "meta_harness"`). They surface only the final structured
result back to the agent — intermediate REPL or proposer chatter stays in
the search filesystem so it doesn't pollute the agent's window.

## Tests

All new code is covered by hermetic tests (no LLM calls):

- `packages/rlm/test` — 28 tests covering prompts, parsers, the JS REPL,
  and the end-to-end loop with a scripted mock client.
- `packages/meta-harness/test` — 17 tests covering the filesystem layout,
  Pareto frontier, and the runner with scripted proposers/evaluators.
- `packages/opencode/test/tool/registry.test.ts` — new assertion that
  `rlm_complete` and `meta_harness_iterate` are registered.

Run from the package directories:

```bash
cd packages/rlm && bun test
cd packages/meta-harness && bun test
cd packages/opencode && bun test test/tool/registry.test.ts
```

## Provenance and design decisions

This fork is intentionally additive: no existing opencode behavior is
modified, and the search-paradigm packages are isolated so they can be
extracted to standalone npm packages in the future.

Notable adaptations:

- **JavaScript REPL.** The reference RLM is Python; the JS backend lets
  the recursive loop run in-process inside opencode without a Python
  dependency. The Python backend is still available for paper parity.
- **AI SDK clients.** Both packages depend on the Vercel AI SDK because
  opencode already does, so adding the packages doesn't pull in new
  provider abstractions.
- **Filesystem-grounded prompts.** The Meta-Harness proposer prompts
  embed the *exact* filesystem paths it should grep, so the proposer
  reaches for the raw history rather than asking for a summary — the
  central observation of the paper.

For full details on the implementations and how to extend them, see each
package's README.
