/**
 * Subset of the Agent Client Protocol (ACP v1) and `agy usage --json` payloads that Preston reads
 * when driving `agy` (checked against Antigravity CLI 1.5.26). Extra fields are ignored.
 */

export interface AcpConfigOptionChoice {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: AcpConfigOptionChoice[];
}

export interface AcpModelDescriptor {
  modelId: string;
  name?: string;
}

export interface AcpSessionResponse {
  sessionId: string;
  models?: {
    availableModels?: AcpModelDescriptor[];
    currentModelId?: string;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: { id: string; name?: string }[];
  };
  configOptions?: AcpConfigOption[];
}

export interface AcpUsageBreakdown {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AcpPromptResponse {
  stopReason?: string;
  usage?: AcpUsageBreakdown;
}

export interface AcpTextContent {
  type?: string;
  text?: string;
}

export interface AcpToolCallPayload {
  sessionUpdate?: string;
  toolCallId?: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed" | string;
  args?: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
}

export interface AcpSessionUpdate {
  sessionUpdate?: string;
  content?: AcpTextContent;
  toolCallId?: string;
  name?: string;
  title?: string;
  status?: string;
  args?: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpRequestPermissionParams {
  sessionId?: string;
  toolCall?: AcpToolCallPayload;
  options?: AcpPermissionOption[];
}

export interface AgyUsageBucket {
  id?: string;
  name?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

export interface AgyUsageGroup {
  name?: string;
  buckets?: AgyUsageBucket[];
}

export interface AgyUsageEnvelope {
  status?: string;
  error?: string;
  command?: {
    name?: string;
    data?: {
      groups?: AgyUsageGroup[];
    };
  };
}
