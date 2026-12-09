export interface UserMessage {
  role: 'user';
  content: string;
}

export interface SystemMessage {
  role: 'system';
  content: string;
}

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ToolCall {
  type: 'toolCall';
  id: string;
  name: string;
  argumentsJson: string;
}

export type StopReason = 'stop' | 'length' | 'toolUse' | 'error' | 'aborted';

export interface Usage {
  input: number;
  output: number;
  cacheRead?: number;
}

export interface ModelExchange {
  requestBody: string;
  response: {
    text: string;
    refusal?: string;
    reasoning?: string;
    tools: { index: number; id: string; name: string; argumentsJson: string }[];
    stopReason: StopReason;
  };
}

export type ObserveModelExchange = (exchange: ModelExchange) => void;

export interface AssistantMessage {
  role: 'assistant';
  content: (TextContent | ToolCall)[];
  stopReason: StopReason;
  usage?: Usage;
  errorMessage?: string;
}

export interface ToolResultMessage {
  role: 'toolResult';
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

export type ModelEvent =
  | { type: 'start' }
  | { type: 'text_delta'; delta: string }
  | { type: 'toolcall_start'; index: number }
  | { type: 'toolcall_delta'; index: number; delta: string }
  | { type: 'toolcall_end'; index: number; call: ToolCall }
  | { type: 'done' | 'error'; message: AssistantMessage };

export type ReadingUpdate =
  | Extract<ModelEvent, { type: 'text_delta' }>
  | { type: 'tool_start'; label: string }
  | { type: 'tool_result'; label: string; content: string; isError: boolean };
