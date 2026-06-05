# @opencode-ai/rlm — Recursive Language Models for opencode

This package implements **Recursive Language Models (RLMs)**, an
inference-time strategy where the root LM is given a query and a programmatic
view of an arbitrarily large context, instead of being asked to swallow the
whole context in a single call.

The implementation follows Alex Zhang's 2025 RLM paper and the reference
[`rlm-minimal`](https://github.com/alexzhang13/rlm-minimal) Python codebase:

- The root LM operates inside a **REPL environment** that exposes the
  context as a `context` variable, a `sub_llm` function for recursive
  sub-LM calls, and `print()` for inspecting intermediate state.
- The model emits fenced ```` ```repl ```` blocks; the runtime executes
  them, feeds back stdout/stderr, and loops until the model emits a
  `FINAL(...)` or `FINAL_VAR(name)` marker.
- Sub-LM calls can use a smaller, cheaper model (e.g. GPT-5-mini) while the
  root LM does the planning — the cost/quality combination behind RLM's
  headline results on OOLONG and BrowseComp-Plus.

Two REPL backends ship in the box:

- `ReplEnv` (default): a Node `vm` sandbox executing JavaScript blocks.
- `PythonReplEnv`: a long-lived `python3` subprocess speaking a line-JSON
  protocol, for parity with the paper's Python examples.

## Install

This package is part of the opencode monorepo. Inside the repo it is
referenced as `@opencode-ai/rlm` via workspace links — no extra install
step. The only runtime peer requirements are an LLM provider key
(`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`).

## Quick start

```ts
import { RLM, openaiClient } from "@opencode-ai/rlm"

const rootClient = await openaiClient("gpt-4o-mini")   // any AI SDK model id
const subClient  = await openaiClient("gpt-4o-mini")   // can be cheaper than the root

const rlm = new RLM({ rootClient, subClient, maxIterations: 12 })
const result = await rlm.completion(megabytesOfText, "Find the magic number.")

console.log(result.answer)
console.log(`iterations=${result.iterations} root=${result.rootCalls} sub=${result.subCalls}`)
```

## CLI

```bash
# inline:
bun run packages/rlm/src/cli.ts \
  --query "What does this codebase do?" \
  --file ./CONTEXT.md \
  --root gpt-5 --sub gpt-5-mini --verbose

# from stdin:
cat README.md | bun run packages/rlm/src/cli.ts -q "Summarize." --stdin
```

## Python REPL backend

Set `replFlavor: "python"` (and optionally `pythonBin`) when constructing
the RLM. The driver script is bootstrapped inline so you don't need to ship
any extra Python files; the subprocess shuts down automatically when the
loop ends.

```ts
const rlm = new RLM({ rootClient, subClient, replFlavor: "python" })
```

## opencode integration

The `rlm_complete` tool defined in `packages/opencode/src/tool/rlm.ts`
exposes RLM as an opencode tool so agents can offload heavy long-context
queries onto a recursive sub-loop without dragging the entire payload
through their own context window.

## Example: needle-in-a-haystack

```bash
OPENAI_API_KEY=… bun run packages/rlm/examples/niah.ts
```

## Testing

```bash
bun test packages/rlm/test
```

The bundled tests use a `mockClient` so they run hermetically — they verify
code-block extraction, FINAL/FINAL_VAR detection, REPL execution, and the
end-to-end loop without making network calls.

## References

- Paper / blog: <https://alexzhang13.github.io/blog/2025/rlm/>
- Reference impl (minimal): <https://github.com/alexzhang13/rlm-minimal>
- Reference impl (full): <https://github.com/alexzhang13/rlm>
