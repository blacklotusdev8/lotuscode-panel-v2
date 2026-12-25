export type BridgeMode = "github" | "mock";
export type RunState = "queued" | "running" | "completed" | "failed" | "cancelled";
export type AgentName = "build" | "plan";
export type ModelMode = "auto" | "exact";

export interface RunSettings {
  repo: string;
  ref: string;
  agent: AgentName;
  model: string;
  modelMode: ModelMode;
  android: boolean;
}

export interface ModelInfo {
  id: string;
  label: string;
  provider: string;
  free?: boolean;
}

export interface AttemptInfo {
  model: string;
  outcome: string;
  waitMin?: number;
}

export interface RunSummary {
  id: string;
  threadId: string;
  state: RunState;
  request: string;
  settings: RunSettings;
  model: string;
  modelMode: ModelMode;
  agent: AgentName;
  repo: string;
  ref: string;
  android: boolean;
  createdAt: string;
  updatedAt: string;
  dispatchedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  lastHeartbeatAt?: string;
  activeModel?: string;
  modelUsed?: string;
  branch?: string;
  pr?: string;
  githubRunId?: string;
  githubRunUrl?: string;
  durationMs?: number;
  sessionId?: string;
  transcriptPath?: string;
  transcriptBytes?: number;
  error?: string;
  attempts?: AttemptInfo[];
  logAvailable?: boolean;
  eventsTruncated?: boolean;
  eventCount?: number;
  cancelRequested?: boolean;
  demo?: boolean;
}

export type OpenCodeEvent = Record<string, any>;

export interface RunDetail extends RunSummary {
  events: OpenCodeEvent[];
  report?: string;
}

export interface ThreadSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  preview: string;
  settings: RunSettings;
  runIds: string[];
  activeRunId?: string;
  lastRunId?: string;
  lastState?: RunState;
  repo?: string;
  runCount: number;
}

export interface ThreadDetail extends ThreadSummary {
  runs: RunDetail[];
}

export interface PanelLimits {
  messageBytes: number;
  messageChars: number;
  contextBytes: number;
}

export interface PanelConfig {
  version: string;
  bridgeMode: BridgeMode;
  githubOwner?: string;
  githubRepo?: string;
  hostRepoLabel?: string;
  workflowFile?: string;
  repos: string[];
  defaultRepo: string;
  defaultRef: string;
  models: ModelInfo[];
  defaultModel: string;
  autoModels: string[];
  agents: Array<{ id: AgentName; label: string; description: string }>;
  limits: PanelLimits;
}

export interface ThreadResponse {
  thread: ThreadSummary;
  run: RunDetail;
  warning?: string;
}

export interface ThreadDetailResponse {
  thread: ThreadDetail;
}

export interface ThreadsResponse {
  threads: ThreadSummary[];
}

export interface RunResponse {
  run: RunDetail;
}

export interface RunLogResponse {
  log: string;
  logAvailable: boolean;
}
