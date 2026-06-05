/**
 * Tests for the prompt/utility parsers. These run without network access and
 * verify the contract the root loop depends on: code-block extraction and
 * FINAL/FINAL_VAR detection.
 */

import { describe, expect, test } from "bun:test"
import {
  findCodeBlocks,
  findFinalAnswer,
  cleanVariableName,
  truncateReplOutput,
} from "../src/utils"
import { buildSystemPrompt, nextActionPrompt } from "../src/prompts"

describe("findCodeBlocks", () => {
  test("extracts a single repl block", () => {
    const text = "Some thinking.\n```repl\nprint(1 + 1)\n```\nDone."
    expect(findCodeBlocks(text)).toEqual(["print(1 + 1)"])
  })

  test("extracts multiple repl blocks", () => {
    const text = "```repl\nlet a = 1;\n```\nthen\n```repl\nlet b = 2;\nprint(b);\n```"
    expect(findCodeBlocks(text)).toEqual(["let a = 1;", "let b = 2;\nprint(b);"])
  })

  test("ignores blocks without the repl tag", () => {
    const text = "```python\nprint(1)\n```\n```javascript\nconsole.log(1)\n```"
    expect(findCodeBlocks(text)).toEqual([])
  })

  test("returns empty when no fenced block", () => {
    expect(findCodeBlocks("plain prose")).toEqual([])
  })
})

describe("findFinalAnswer", () => {
  test("detects FINAL", () => {
    expect(findFinalAnswer("Reasoning.\nFINAL(42)")).toEqual({ kind: "FINAL", content: "42" })
  })

  test("detects FINAL_VAR and strips quotes", () => {
    expect(findFinalAnswer("FINAL_VAR(answer)")).toEqual({ kind: "FINAL_VAR", content: "answer" })
  })

  test("prefers FINAL_VAR when both appear", () => {
    const text = "FINAL_VAR(buffer)\nFINAL(fallback)"
    expect(findFinalAnswer(text)).toEqual({ kind: "FINAL_VAR", content: "buffer" })
  })

  test("returns null when neither marker is present", () => {
    expect(findFinalAnswer("Let me think about this")).toBeNull()
  })

  test("tolerates leading whitespace", () => {
    expect(findFinalAnswer("   FINAL(done)")).toEqual({ kind: "FINAL", content: "done" })
  })
})

describe("cleanVariableName", () => {
  test("strips quotes", () => {
    expect(cleanVariableName('"foo"')).toBe("foo")
    expect(cleanVariableName("'bar'")).toBe("bar")
  })

  test("strips trailing whitespace", () => {
    expect(cleanVariableName(" baz \n")).toBe("baz")
  })
})

describe("truncateReplOutput", () => {
  test("keeps small outputs intact", () => {
    expect(truncateReplOutput("hi")).toBe("hi")
  })

  test("caps line length", () => {
    const long = "x".repeat(3000)
    const truncated = truncateReplOutput(long)
    expect(truncated.length).toBeLessThan(long.length)
    expect(truncated).toContain("... [+")
  })
})

describe("buildSystemPrompt", () => {
  test("mentions sub_llm and FINAL markers", () => {
    const prompt = buildSystemPrompt("js")
    expect(prompt).toContain("sub_llm")
    expect(prompt).toContain("FINAL(")
    expect(prompt).toContain("FINAL_VAR(")
    expect(prompt).toContain("```repl")
  })

  test("python flavor swaps the examples", () => {
    const prompt = buildSystemPrompt("python")
    expect(prompt).toContain("import re")
  })
})

describe("nextActionPrompt", () => {
  test("first iteration nudges to look at context", () => {
    const p = nextActionPrompt("q", 0)
    expect(p).toContain("not interacted with the REPL")
  })

  test("later iterations reference history", () => {
    const p = nextActionPrompt("q", 3)
    expect(p).toContain("previous interactions")
  })

  test("final iteration asks for synthesis", () => {
    const p = nextActionPrompt("q", 5, true)
    expect(p).toContain("final answer")
  })
})
