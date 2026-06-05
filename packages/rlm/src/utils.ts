/**
 * Parsing and message-management helpers used by the RLM main loop.
 *
 * The regexes here mirror the reference implementation: we look for fenced
 * blocks tagged ```` ```repl ```` and for top-of-line FINAL / FINAL_VAR
 * markers. Both are robust to leading whitespace because models love to
 * indent their tool calls.
 */

export interface FinalAnswer {
  kind: "FINAL" | "FINAL_VAR"
  content: string
}

const REPL_BLOCK_RE = /```repl\s*\n([\s\S]*?)\n```/g
const FINAL_VAR_RE = /^\s*FINAL_VAR\(([\s\S]*?)\)\s*$/m
const FINAL_RE = /^\s*FINAL\(([\s\S]*?)\)\s*$/m

/**
 * Return every code block in `text` tagged with the `repl` language. Returns
 * an empty array if the model produced none. Matches `find_code_blocks` from
 * the reference; we use `[\s\S]*?` for the body to be safe across newlines.
 */
export function findCodeBlocks(text: string): string[] {
  const blocks: string[] = []
  REPL_BLOCK_RE.lastIndex = 0
  for (const match of text.matchAll(REPL_BLOCK_RE)) {
    const body = match[1] ?? ""
    blocks.push(body.trim())
  }
  return blocks
}

/**
 * Try to find a final answer marker in the response. FINAL_VAR is checked
 * before FINAL so that a response containing both treats the variable
 * indirection as the source of truth (matches the reference).
 */
export function findFinalAnswer(text: string): FinalAnswer | null {
  const varMatch = text.match(FINAL_VAR_RE)
  if (varMatch) return { kind: "FINAL_VAR", content: (varMatch[1] ?? "").trim() }
  const finalMatch = text.match(FINAL_RE)
  if (finalMatch) return { kind: "FINAL", content: (finalMatch[1] ?? "").trim() }
  return null
}

/**
 * Strip surrounding quotes/whitespace from a variable name the LM emitted in
 * FINAL_VAR(...). Models sometimes wrap names in quotes; we accept either.
 */
export function cleanVariableName(name: string): string {
  return name
    .trim()
    .replace(/^['"`]+|['"`]+$/g, "")
    .trim()
}

const MAX_OUTPUT_CHARS = 100_000
const MAX_LINE_CHARS = 2_000

/**
 * Truncate REPL output sent back into the root LM. We cap individual lines
 * (so a single 10MB string dump doesn't blow up the context) and the total
 * payload. This matches the reference's truncation policy which was 100k
 * total, generalized to per-line caps for noisy stack traces.
 */
export function truncateReplOutput(output: string): string {
  const lines = output.split("\n").map((line) => {
    if (line.length <= MAX_LINE_CHARS) return line
    return line.slice(0, MAX_LINE_CHARS) + `... [+${line.length - MAX_LINE_CHARS} chars]`
  })
  let joined = lines.join("\n")
  if (joined.length > MAX_OUTPUT_CHARS) {
    joined = joined.slice(0, MAX_OUTPUT_CHARS) + "\n... [output truncated]"
  }
  return joined
}

/**
 * Format an execution result as the user-visible block that gets fed back
 * into the root LM. Mirrors `add_execution_result_to_messages` from the
 * reference: we show the executed code and a stdout/stderr block.
 */
export function formatReplResult(code: string, stdout: string, stderr: string, vars: string[]): string {
  const parts = [`Code executed:\n\`\`\`${codeFence(code)}\n${code}\n\`\`\``, ""]
  const body: string[] = []
  if (stdout) body.push(`stdout:\n${stdout}`)
  if (stderr) body.push(`stderr:\n${stderr}`)
  if (vars.length > 0) body.push(`REPL variables: [${vars.join(", ")}]`)
  parts.push("REPL output:")
  parts.push(body.length ? body.join("\n\n") : "(no output)")
  return truncateReplOutput(parts.join("\n"))
}

/**
 * The fence tag we put around the echoed code. We use "javascript" by default
 * so models that scan their own history get syntax highlighting hints; the
 * fence is purely cosmetic.
 */
function codeFence(code: string): string {
  if (/^\s*(?:import |from |def |print\(|#|class )/.test(code)) return "python"
  return "javascript"
}
