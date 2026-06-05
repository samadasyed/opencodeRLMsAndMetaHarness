/**
 * Public entry point for `@opencode-ai/rlm`.
 *
 * Usage:
 *   import { RLM, openaiClient } from "@opencode-ai/rlm"
 *   const root = await openaiClient("gpt-5")
 *   const sub = await openaiClient("gpt-5-mini")
 *   const rlm = new RLM({ rootClient: root, subClient: sub })
 *   const result = await rlm.completion(hugeCorpus, "Find the magic number.")
 *   console.log(result.answer)
 */

export { RLM, completion, type RLMOptions, type RLMResult, type RLMTrace } from "./rlm"
export { ReplEnv, type ReplResult, type ReplEnvOptions } from "./repl"
export { PythonReplEnv, type PythonReplOptions } from "./python-repl"
export {
  buildSystemPrompt,
  nextActionPrompt,
  DEFAULT_QUERY,
  SUB_LLM_DEFAULT_INSTRUCTION,
  type ReplFlavor,
} from "./prompts"
export {
  aiSdkClient,
  openaiClient,
  anthropicClient,
  mockClient,
  type LLMClient,
  type Message,
  type CompletionOptions,
  type Role,
} from "./llm-client"
export { heuristicNeedleRootClient, heuristicExtractionSubClient } from "./demo-client"
export {
  findCodeBlocks,
  findFinalAnswer,
  cleanVariableName,
  formatReplResult,
  truncateReplOutput,
  type FinalAnswer,
} from "./utils"
