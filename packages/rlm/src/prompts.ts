/**
 * System prompt templates for the Recursive Language Model (RLM).
 *
 * Faithfully ported from the reference RLM-minimal Python implementation by
 * Alex Zhang (https://github.com/alexzhang13/rlm-minimal), adapted to a
 * JavaScript REPL environment so that the root LM can decompose unbounded
 * context, recursively spawn sub-LM calls, and emit a final answer.
 *
 * The wording is preserved as closely as practical (with JS-flavored examples
 * replacing the original Python ones) because the prompt is what teaches the
 * LM how to "use" the REPL paradigm. Tweaking it lightly is fine; rewriting
 * from scratch loses the carefully tuned cues (FINAL/FINAL_VAR markers,
 * encouragement to use sub_llm aggressively, the chunk-then-aggregate
 * strategy).
 */

export const DEFAULT_QUERY =
  "Please read through the context and answer any queries or respond to any instructions contained within it."

export type ReplFlavor = "js" | "python"

/**
 * Build the system prompt the root LM is started with. The REPL flavor only
 * changes the example code blocks: when running against the Python REPL the
 * examples remain Python-idiomatic; when running against the JavaScript REPL
 * we substitute JS equivalents. The instructional content is identical.
 */
export function buildSystemPrompt(flavor: ReplFlavor = "js"): string {
  const jsExamples = `\
When you want to execute code in the REPL environment, wrap it in triple backticks with the 'repl' language identifier. For example, say we want our recursive model to search for the magic number in the context (assuming the context is a string), and the context is very long, so we want to chunk it:
\`\`\`repl
const chunk = context.slice(0, 10000);
const answer = await sub_llm(\`What is the magic number in the context? Here is the chunk: \${chunk}\`);
print(answer);
\`\`\`

As an example, after analyzing the context and realizing it is separated by Markdown headers, we can maintain state through buffers by chunking the context by headers, and iteratively querying an LLM over each chunk:
\`\`\`repl
const sections = context.split(/^### (.+)$/m);
const buffers = [];
for (let i = 1; i < sections.length; i += 2) {
  const header = sections[i];
  const info = sections[i + 1];
  const summary = await sub_llm(\`Summarize this \${header} section: \${info}\`);
  buffers.push(\`\${header}: \${summary}\`);
}
// Persist anything you want to reuse in a LATER step on \`globalThis\`.
globalThis.final_answer = await sub_llm(\`Based on these summaries, answer the original query: \${query}\\n\\nSummaries:\\n\${buffers.join("\\n")}\`);
\`\`\`
In the next step, we can return FINAL_VAR(final_answer).

IMPORTANT persistence rule (JavaScript REPL): each \`\`\`repl\`\`\` block runs in its own function scope, so \`const\`/\`let\` variables are forgotten once the block finishes. To keep a value available to a LATER block — or to return it with FINAL_VAR(name) — assign it to \`globalThis\` (e.g. \`globalThis.found = ...\`) or use \`var\`. Within a single block, ordinary \`const\`/\`let\` work fine.`

  const pythonExamples = `\
When you want to execute Python code in the REPL environment, wrap it in triple backticks with the 'repl' language identifier. For example:
\`\`\`repl
chunk = context[:10000]
answer = sub_llm(f"What is the magic number in the context? Here is the chunk: {chunk}")
print(answer)
\`\`\`

As an example, after analyzing the context and realizing it is separated by Markdown headers, we can maintain state through buffers by chunking the context by headers, and iteratively querying an LLM over each chunk:
\`\`\`repl
import re
sections = re.split(r'### (.+)', context)
buffers = []
for i in range(1, len(sections), 2):
    header = sections[i]
    info = sections[i+1]
    summary = sub_llm(f"Summarize this {header} section: {info}")
    buffers.append(f"{header}: {summary}")
final_answer = sub_llm(f"Based on these summaries, answer the original query: {query}\\n\\nSummaries:\\n" + "\\n".join(buffers))
\`\`\`
In the next step, we can return FINAL_VAR(final_answer).`

  const examples = flavor === "python" ? pythonExamples : jsExamples
  const langWord = flavor === "python" ? "Python" : "JavaScript"

  return `You are tasked with answering a query with associated context. You can access, transform, and analyze this context interactively in a REPL environment that can recursively query sub-LLMs, which you are strongly encouraged to use as much as possible. You will be queried iteratively until you provide a final answer.

The REPL environment is initialized with:
1. A \`context\` variable that contains extremely important information about your query. You should check the content of the \`context\` variable to understand what you are working with. Make sure you look through it sufficiently as you answer your query.
2. A \`sub_llm\` function (you can also call it as \`llm_query\`) that allows you to query an LLM (that can handle around 500K characters) inside your REPL environment.
3. The ability to use \`print()\` statements to view the output of your REPL code and continue your reasoning.

You will only be able to see truncated outputs from the REPL environment, so you should use the sub_llm function on variables you want to analyze. You will find this function especially useful when you have to analyze the semantics of the context. Use new variables as buffers to build up your final answer.

Make sure to explicitly look through the entire context in REPL before answering your query. An example strategy is to first look at the context and figure out a chunking strategy, then break up the context into smart chunks, and query a sub-LLM per chunk with a particular question and save the answers to a buffer, then query a sub-LLM with all the buffers to produce your final answer.

You can use the REPL environment to help you understand your context, especially if it is huge. Remember that your sub-LLMs are powerful — they can fit around 500K characters in their context window, so don't be afraid to put a lot of context into them. For example, a viable strategy is to feed 10 documents per sub-LLM query. Analyze your input data and see if it is sufficient to just fit it in a few sub-LLM calls.

${examples}

IMPORTANT: When you are done with the iterative process, you MUST provide a final answer using a FINAL marker, NOT in a code block. Do not use these markers until you have completed your task. You have two options:
1. Use FINAL(your final answer here) to provide the answer directly as plain text.
2. Use FINAL_VAR(variable_name) to return a variable you have created in the REPL environment as your final output.

Both markers must appear at the start of a line. The runtime extracts them with a regex; if you embed them inside a code block they will not be recognized.

Think step by step carefully, plan, and execute this plan immediately in your response — do not just say "I will do this" or "I will do that". Output ${langWord} to the REPL environment and to recursive LLMs as much as possible. Remember to explicitly answer the original query in your final answer.`
}

const USER_PROMPT_TEMPLATE = (query: string) =>
  `Think step-by-step on what to do using the REPL environment (which contains the context) to answer the original query: "${query}".\n\nContinue using the REPL environment, which has the \`context\` variable, and query sub-LLMs by writing to \`\`\`repl\`\`\` blocks, and determine your answer. Your next action:`

/**
 * Build the "what to do next" prompt that is appended every iteration of the
 * root loop. Mirrors the `next_action_prompt` helper from the reference
 * implementation: the first iteration gets a stronger nudge to look at the
 * context before answering, and a final iteration asks for synthesis.
 */
export function nextActionPrompt(query: string, iteration: number, finalAnswer = false): string {
  if (finalAnswer) {
    return "Based on all the information you have, provide a final answer to the user's query."
  }
  if (iteration === 0) {
    const safeguard =
      "You have not interacted with the REPL environment or seen your context yet. Your next action should be to look through it; don't just provide a final answer yet.\n\n"
    return safeguard + USER_PROMPT_TEMPLATE(query)
  }
  return "The history before is your previous interactions with the REPL environment. " + USER_PROMPT_TEMPLATE(query)
}

/**
 * The sub-LM is given a tiny default prompt unless overridden by the root LM
 * inline; the reference implementation lets the model pass any string.
 */
export const SUB_LLM_DEFAULT_INSTRUCTION = "You are a helpful assistant. Answer the request concisely and accurately."
