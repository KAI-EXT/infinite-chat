/** Types the layers share. They live here, not in a sibling module, so a core file can name a model choice
 * without importing the pi harness through the compactor. See docs/PORTING-TO-DSH.md §4.1. */

/** Pi's own union (pi-agent-core `dist/types.d.ts:300`). A level the model can't take is clamped before it is sent. */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelChoice { provider: string; model: string; thinking: ThinkingLevel }
/** Why a subagent run ended. `prompts.ts` words the handoff from it; `runs.ts` owns the state machine around it. */
export type FinishReason = 'complete' | 'disconnected' | 'owner-stopped' | 'failed';
