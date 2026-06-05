/**
 * Proposer surface exports.
 */

export { nativeProposer, type NativeProposerOptions } from "./native"
export { claudeCodeProposer, type ClaudeCodeProposerOptions } from "./claude-code"
export type { Proposer, ProposerInput, ProposerOutput } from "./types"
export { buildSystemPrompt, buildIterationPrompt, type ProposerPromptInput } from "./prompts"
