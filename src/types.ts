export type RunMode = "single" | "chat" | "compare";

export type HeaderKV = {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
};

export type GenerationParams = {
  temperature: number;
  maxTokens: number;
  topP: number;
  presencePenalty: number;
  frequencyPenalty: number;
  stream: true;
};

export type EndpointProfile = {
  id: string;
  name: string;
  endpointUrl: string;
  modelsUrlOverride?: string;
  customHeaders: HeaderKV[];
  defaultModel?: string;
  defaultParams: GenerationParams;
  createdAt: string;
  updatedAt: string;
};

export type PromptPreset = {
  id: string;
  name: string;
  systemPrompt: string;
  userPromptTemplate: string;
  createdAt: string;
  updatedAt: string;
};

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
};

export type ChatSession = {
  id: string;
  title: string;
  profileId: string;
  model: string;
  systemPrompt: string;
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
};

export type CompareScenario = {
  id: string;
  label: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
};

export type TokenUsage = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
};

export type RunRecord = {
  id: string;
  mode: RunMode;
  profileId: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  output: string;
  status: "completed" | "error" | "cancelled";
  latencyMs?: number;
  usage?: TokenUsage;
  error?: {
    type: string;
    message: string;
    code?: string;
    detail?: string;
  };
  createdAt: string;
};

export type AppSettings = {
  activeProfileId?: string;
  compareConcurrency: number;
};

export type AppState = {
  schemaVersion: 1;
  profiles: EndpointProfile[];
  promptPresets: PromptPreset[];
  chatSessions: ChatSession[];
  compareScenarios: CompareScenario[];
  runHistory: RunRecord[];
  modelCache: Record<string, string[]>;
  settings: AppSettings;
};

export type StreamMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type StreamRunRequest = {
  runId: string;
  profileId: string;
  endpointUrl: string;
  model: string;
  messages: StreamMessage[];
  customHeaders: HeaderKV[];
  params: {
    temperature?: number;
    maxTokens?: number;
    topP?: number;
    presencePenalty?: number;
    frequencyPenalty?: number;
  };
};

export type RunOutcome = {
  runId: string;
  status: "completed" | "error" | "cancelled";
  output: string;
  latencyMs?: number;
  usage?: TokenUsage;
  statusCode?: number;
  error?: {
    message: string;
    code?: string;
    detail?: string;
  };
};

export type RunStartedEvent = {
  runId: string;
  startedAt: string;
};

export type RunDeltaEvent = {
  runId: string;
  delta: string;
};

export type RunCompletedEvent = {
  runId: string;
  output: string;
  latencyMs: number;
  statusCode?: number;
  usage?: TokenUsage;
};

export type RunErrorEvent = {
  runId: string;
  message: string;
  statusCode?: number;
  body?: string;
};

export type RunCancelledEvent = {
  runId: string;
};
