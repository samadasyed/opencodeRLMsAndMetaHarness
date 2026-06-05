/**
 * Deterministic demo clients.
 *
 * These let you run the *real* RLM loop — real REPL execution, real
 * recursive sub-LM calls, real FINAL_VAR resolution — without any API key
 * or network access. The "intelligence" is a small heuristic state machine
 * rather than a real model, but everything around it (the REPL, the
 * recursion, the answer extraction) is the genuine machinery.
 *
 * This is what powers `demo/rlm.ts`. If you set OPENAI_API_KEY you can swap
 * these for `openaiClient(...)` and the exact same loop runs against a real
 * model.
 */

import type { LLMClient, Message } from "./llm-client"

function joinMessages(prompt: string | Message[]): string {
  if (typeof prompt === "string") return prompt
  return prompt.map((m) => m.content).join("\n")
}

/**
 * A heuristic "root model" that solves needle-in-a-haystack retrieval by
 * driving the REPL the way the system prompt teaches: peek at the context,
 * grep for the target line, hand that line to a sub-LM to extract the
 * number, then return it via FINAL_VAR.
 *
 * It decides what to do next by counting how many REPL outputs already
 * exist in the transcript — a deliberately simple, observable state
 * machine so the demo narration is easy to follow.
 */
export function heuristicNeedleRootClient(): LLMClient {
  return {
    id: "demo-root(heuristic)",
    async completion(prompt) {
      const transcript = joinMessages(prompt)
      const steps = (transcript.match(/REPL output:/g) ?? []).length

      // Step 0 — peek: understand the shape/size of the context.
      if (steps === 0) {
        return [
          "I'll start by inspecting the context to understand its size and shape.",
          "```repl",
          'print("context length (chars): " + context.length);',
          'print("line count: " + context.split("\\n").length);',
          'print("first 120 chars: " + context.slice(0, 120));',
          "```",
        ].join("\n")
      }

      // Step 1 — grep: narrow ~100k lines down to the one that matters,
      // and persist it on globalThis so a later block can use it.
      if (steps === 1) {
        return [
          "The context is huge, so I'll grep for the line mentioning the magic number rather than read it all.",
          "```repl",
          'const lines = context.split("\\n");',
          "const hits = lines.filter((l) => /magic number/i.test(l));",
          'globalThis.candidateLine = hits.length ? hits[0] : "(not found)";',
          'print("matching lines: " + hits.length);',
          'print("candidate line: " + globalThis.candidateLine);',
          "```",
        ].join("\n")
      }

      // Step 2 — recurse: hand the single candidate line to a sub-LM to
      // extract just the number. This is the recursive call that makes
      // this an RLM and not a plain grep.
      if (steps === 2) {
        return [
          "Now I'll use a recursive sub-LM call to extract just the number from that one line.",
          "```repl",
          "globalThis.answer = await sub_llm(",
          '  "Extract ONLY the number from this line, digits only: " + globalThis.candidateLine',
          ");",
          'print("sub-LM extracted: " + globalThis.answer);',
          "```",
        ].join("\n")
      }

      // Step 3+ — finish: return the persisted answer variable.
      return [
        "I have the answer extracted by the sub-LM. Returning it now.",
        "FINAL_VAR(answer)",
      ].join("\n")
    },
  }
}

/**
 * A heuristic "sub model" that just pulls the first long run of digits out
 * of whatever prompt it's handed. Good enough to play the extraction role
 * in the needle demo deterministically.
 */
export function heuristicExtractionSubClient(): LLMClient {
  return {
    id: "demo-sub(heuristic)",
    async completion(prompt) {
      const text = joinMessages(prompt)
      const match = text.match(/\b(\d{4,})\b/)
      return match ? (match[1] as string) : "no number found"
    },
  }
}
