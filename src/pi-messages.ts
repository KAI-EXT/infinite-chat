import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Msg } from './types.ts';

/** The one crossing between the two message vocabularies. `Msg` (src/types.ts) names the fields core reads, so a pi
 * message is assignable to it but not the other way round. Everything that crosses back was pi's to begin with — a
 * session entry, a stream reply, a user message core rebuilt from one — so the value is already pi-shaped at runtime
 * and the cast adds nothing that was not there. Core never imports this file; only the pi layer does.
 * See docs/PORTING-TO-DSH.md §4.1. */

export const piMessage = (message: Msg): AgentMessage => message as unknown as AgentMessage;

export const piMessages = (messages: readonly Msg[]): AgentMessage[] => messages as unknown as AgentMessage[];
