/** Types the layers share. They live here, not in a sibling module, so a core file can name a model choice
 * without importing the pi harness through the compactor. See docs/PORTING-TO-DSH.md §4.1. */

/** Pi's own union (pi-agent-core `dist/types.d.ts:300`). A level the model can't take is clamped before it is sent. */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelChoice { provider: string; model: string; thinking: ThinkingLevel }
/** Why a subagent run ended. `prompts.ts` words the handoff from it; `runs.ts` owns the state machine around it. */
export type FinishReason = 'complete' | 'disconnected' | 'owner-stopped' | 'failed';

/* The message vocabulary. Pi writes these shapes (pi-ai `dist/types.d.ts`), and core names only the fields it reads,
 * so a pi message is assignable here without core importing pi. Going the other way — core messages handed back to
 * the harness — is the one crossing between the two vocabularies, and it has a name: `asAgentMessages` in src/index.ts. */

export interface Usage {
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface TextBlock { type: 'text'; text: string }
export interface ThinkingBlock { type: 'thinking'; thinking: string }
/** `arguments` stays unknown: core only ever prints a tool call, never reads inside it. */
export interface ToolCallBlock { type: 'toolCall'; id: string; name: string; arguments: unknown }
export interface ImageBlock { type: 'image'; data: string; mimeType: string }
export type Block = TextBlock | ThinkingBlock | ToolCallBlock | ImageBlock;
export type Content = string | readonly Block[];

/** A tool definition, carried through the transcript untouched (`toolsAdded`). */
export interface ToolDef { name: string; description?: string; parameters?: unknown }
/** A tool's name on its own, as `toolsRemoved` retires it. */
export interface ToolRef { name: string }

export interface SystemMsg {
  role: 'system'; content: Content; sections?: Record<string, string | null>;
  toolsAdded?: readonly ToolDef[]; toolsRemoved?: readonly ToolRef[]; timestamp: number;
}
export interface UserMsg { role: 'user'; content: Content; timestamp: number }
export interface AssistantMsg {
  role: 'assistant'; content: readonly Block[]; api: string; provider: string; model: string;
  usage: Usage; stopReason: string; errorMessage?: string; rawStopReason?: string; timestamp: number;
}
export interface ToolResultMsg {
  role: 'toolResult'; toolCallId: string; toolName: string; content: readonly Block[];
  usage?: Usage; isError?: boolean; timestamp: number;
}
export interface CustomMsg {
  role: 'custom'; customType: string; content: Content; display: boolean; details?: unknown; timestamp: number;
}
/* Message kinds the harness adds on its own. Core passes them through untouched — it neither logs nor replays them —
 * but has to accept them, because the harness hands its whole transcript down. */
export interface BashMsg { role: 'bashExecution'; timestamp: number }
export interface BranchSummaryMsg { role: 'branchSummary'; summary: string; timestamp: number }
export interface CompactionSummaryMsg { role: 'compactionSummary'; summary: string; timestamp: number }
/** One message in a transcript: pi's `AgentMessage` is assignable to it field for field. */
export type Msg = SystemMsg | UserMsg | AssistantMsg | ToolResultMsg | CustomMsg
  | BashMsg | BranchSummaryMsg | CompactionSummaryMsg;

/* A session log entry, as core reads it (`transcript.previousExchange`, `usage.backfill`). The kinds core never reads
 * keep their discriminator and nothing else; `usage` rides along because the accounting does read it. */
export interface EntryBase { id: string; timestamp: string }
export interface MessageEntry extends EntryBase { type: 'message'; message: Msg }
export interface UsageEntry extends EntryBase { type: 'usage'; usage?: Usage }
export interface CustomLogEntry extends EntryBase { type: 'custom'; customType: string; data?: unknown }
export interface CustomMessageLogEntry extends EntryBase {
  type: 'custom_message'; customType: string; content: Content; display: boolean;
}
/** The kinds core walks past: a model or thinking-level change, a compaction, a label, a context edit, session info. */
export interface OtherEntry extends EntryBase {
  type: 'thinking_level_change' | 'model_change' | 'compaction' | 'branch_summary' | 'context_edit' | 'label' | 'session_info';
  usage?: Usage;
}
export type Entry = MessageEntry | UsageEntry | CustomLogEntry | CustomMessageLogEntry | OtherEntry;
