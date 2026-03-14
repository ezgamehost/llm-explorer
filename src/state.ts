import type {
  AppState,
  ChatMessage,
  ChatSession,
  CompareScenario,
  EndpointProfile,
  GenerationParams,
  PromptPreset,
  RunRecord,
} from "./types";

export const STORAGE_KEY = "llmExplorerStateV1";
export const MAX_HISTORY_ITEMS = 500;
export const MAX_HISTORY_OUTPUT_CHARS = 20_000;
const SENSITIVE_HEADER_KEYS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);

const DEFAULT_ENDPOINT =
  "https://gateway.ai.cloudflare.com/v1/YOUR_ACCOUNT/YOUR_GATEWAY/openai/chat/completions";

export function createId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function defaultGenerationParams(): GenerationParams {
  return {
    temperature: 0.7,
    maxTokens: 1024,
    topP: 1,
    presencePenalty: 0,
    frequencyPenalty: 0,
    stream: true,
  };
}

export function createDefaultProfile(): EndpointProfile {
  const ts = nowIso();
  return {
    id: createId(),
    name: "Default Cloudflare Gateway",
    endpointUrl: DEFAULT_ENDPOINT,
    modelsUrlOverride: "",
    customHeaders: [],
    defaultModel: "gpt-4.1-mini",
    defaultParams: defaultGenerationParams(),
    createdAt: ts,
    updatedAt: ts,
  };
}

export function createDefaultScenario(defaultModel = "gpt-4.1-mini"): CompareScenario {
  return {
    id: createId(),
    label: "Baseline",
    model: defaultModel,
    systemPrompt: "You are a concise assistant.",
    userPrompt: "Summarize the benefits of using Cloudflare AI Gateway.",
  };
}

export function emptyState(): AppState {
  const profile = createDefaultProfile();
  return {
    schemaVersion: 1,
    profiles: [profile],
    promptPresets: [],
    chatSessions: [],
    compareScenarios: [createDefaultScenario(profile.defaultModel ?? "")],
    runHistory: [],
    modelCache: {},
    settings: {
      activeProfileId: profile.id,
      compareConcurrency: 3,
    },
  };
}

function coerceNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.round(clampNumber(value, min, max));
}

function truncateForHistory(output: string): string {
  if (output.length <= MAX_HISTORY_OUTPUT_CHARS) {
    return output;
  }
  return `${output.slice(0, MAX_HISTORY_OUTPUT_CHARS)}\n\n[output truncated for local storage safety]`;
}

function sanitizeHeaders(input: unknown): EndpointProfile["customHeaders"] {
  if (!Array.isArray(input)) {
    return [];
  }

  const headers: EndpointProfile["customHeaders"] = [];
  input.forEach((item) => {
    if (!item || typeof item !== "object") {
      return;
    }

    const source = item as { id?: unknown; key?: unknown; value?: unknown; enabled?: unknown };
    const key = typeof source.key === "string" ? source.key : "";
    const normalizedKey = key.trim().toLowerCase();
    if (normalizedKey && SENSITIVE_HEADER_KEYS.has(normalizedKey)) {
      return;
    }

    headers.push({
      id: typeof source.id === "string" ? source.id : createId(),
      key,
      value: typeof source.value === "string" ? source.value : "",
      enabled: Boolean(source.enabled),
    });
  });

  return headers;
}

function normalizePromptPresets(input: unknown): PromptPreset[] {
  if (!Array.isArray(input)) {
    return [];
  }

  return input
    .map((item) => {
      if (!item || typeof item !== "object") {
        return null;
      }
      const source = item as Partial<PromptPreset>;
      return {
        id: typeof source.id === "string" ? source.id : createId(),
        name: typeof source.name === "string" ? source.name : "Untitled preset",
        systemPrompt: typeof source.systemPrompt === "string" ? source.systemPrompt : "",
        userPromptTemplate:
          typeof source.userPromptTemplate === "string" ? source.userPromptTemplate : "",
        createdAt: typeof source.createdAt === "string" ? source.createdAt : nowIso(),
        updatedAt: typeof source.updatedAt === "string" ? source.updatedAt : nowIso(),
      };
    })
    .filter((item): item is PromptPreset => item !== null);
}

function normalizeProfiles(input: unknown): EndpointProfile[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const normalized: EndpointProfile[] = [];

  input.forEach((item) => {
    if (!item || typeof item !== "object") {
      return;
    }

    const source = item as Partial<EndpointProfile>;
    const params = source.defaultParams;

    normalized.push({
      id: typeof source.id === "string" ? source.id : createId(),
      name: typeof source.name === "string" ? source.name : "Untitled Profile",
      endpointUrl: typeof source.endpointUrl === "string" ? source.endpointUrl : "",
      modelsUrlOverride: typeof source.modelsUrlOverride === "string" ? source.modelsUrlOverride : "",
      customHeaders: sanitizeHeaders(source.customHeaders),
      defaultModel: typeof source.defaultModel === "string" ? source.defaultModel : "",
      defaultParams: {
        temperature: clampNumber(coerceNumber(params?.temperature, 0.7), 0, 2),
        maxTokens: clampInteger(coerceNumber(params?.maxTokens, 1024), 1, 16000),
        topP: clampNumber(coerceNumber(params?.topP, 1), 0, 1),
        presencePenalty: clampNumber(coerceNumber(params?.presencePenalty, 0), -2, 2),
        frequencyPenalty: clampNumber(coerceNumber(params?.frequencyPenalty, 0), -2, 2),
        stream: true,
      },
      createdAt: typeof source.createdAt === "string" ? source.createdAt : nowIso(),
      updatedAt: typeof source.updatedAt === "string" ? source.updatedAt : nowIso(),
    });
  });

  return normalized;
}

function normalizeCompare(input: unknown): CompareScenario[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const normalized: CompareScenario[] = [];

  input.forEach((item) => {
    if (!item || typeof item !== "object") {
      return;
    }

    const source = item as Partial<CompareScenario>;
    normalized.push({
      id: typeof source.id === "string" ? source.id : createId(),
      label: typeof source.label === "string" ? source.label : "Scenario",
      model: typeof source.model === "string" ? source.model : "",
      systemPrompt: typeof source.systemPrompt === "string" ? source.systemPrompt : "",
      userPrompt: typeof source.userPrompt === "string" ? source.userPrompt : "",
    });
  });

  return normalized;
}

function normalizeHistory(input: unknown): RunRecord[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const normalized: RunRecord[] = [];

  input.forEach((item) => {
    if (!item || typeof item !== "object") {
      return;
    }

    const source = item as Partial<RunRecord>;
    if (source.mode !== "single" && source.mode !== "chat" && source.mode !== "compare") {
      return;
    }
    if (source.status !== "completed" && source.status !== "error" && source.status !== "cancelled") {
      return;
    }

    normalized.push({
      id: typeof source.id === "string" ? source.id : createId(),
      mode: source.mode,
      profileId: typeof source.profileId === "string" ? source.profileId : "",
      model: typeof source.model === "string" ? source.model : "",
      systemPrompt: typeof source.systemPrompt === "string" ? source.systemPrompt : "",
      userPrompt: typeof source.userPrompt === "string" ? source.userPrompt : "",
      output: truncateForHistory(typeof source.output === "string" ? source.output : ""),
      status: source.status,
      latencyMs:
        typeof source.latencyMs === "number" && Number.isFinite(source.latencyMs)
          ? source.latencyMs
          : undefined,
      usage: source.usage,
      error: source.error,
      createdAt: typeof source.createdAt === "string" ? source.createdAt : nowIso(),
    });
  });

  return normalized.slice(0, MAX_HISTORY_ITEMS);
}

function normalizeChatMessages(input: unknown): ChatMessage[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const normalized: ChatMessage[] = [];
  input.forEach((item) => {
    if (!item || typeof item !== "object") {
      return;
    }

    const source = item as Partial<ChatMessage>;
    if (source.role !== "user" && source.role !== "assistant") {
      return;
    }

    normalized.push({
      id: typeof source.id === "string" ? source.id : createId(),
      role: source.role,
      content: typeof source.content === "string" ? source.content : "",
      createdAt: typeof source.createdAt === "string" ? source.createdAt : nowIso(),
    });
  });

  return normalized;
}

function normalizeChatSessions(input: unknown): ChatSession[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const normalized: ChatSession[] = [];
  input.forEach((item) => {
    if (!item || typeof item !== "object") {
      return;
    }

    const source = item as Partial<ChatSession>;
    normalized.push({
      id: typeof source.id === "string" ? source.id : createId(),
      title: typeof source.title === "string" ? source.title : "Chat",
      profileId: typeof source.profileId === "string" ? source.profileId : "",
      model: typeof source.model === "string" ? source.model : "",
      systemPrompt: typeof source.systemPrompt === "string" ? source.systemPrompt : "",
      messages: normalizeChatMessages(source.messages),
      createdAt: typeof source.createdAt === "string" ? source.createdAt : nowIso(),
      updatedAt: typeof source.updatedAt === "string" ? source.updatedAt : nowIso(),
    });
  });

  return normalized;
}

function normalizeModelCache(input: unknown): Record<string, string[]> {
  if (!input || typeof input !== "object") {
    return {};
  }

  const entries = Object.entries(input as Record<string, unknown>);
  const cache: Record<string, string[]> = {};
  entries.forEach(([profileId, models]) => {
    if (!Array.isArray(models)) {
      return;
    }
    const validModels = models.filter((model): model is string => typeof model === "string");
    if (validModels.length > 0) {
      cache[profileId] = validModels;
    }
  });
  return cache;
}

export function normalizeImportedState(input: unknown): AppState {
  const fallback = emptyState();

  if (!input || typeof input !== "object") {
    return fallback;
  }

  const source = input as Partial<AppState>;

  const profiles = normalizeProfiles(source.profiles);
  const selectedProfiles = profiles.length > 0 ? profiles : fallback.profiles;
  const activeProfileId =
    typeof source.settings?.activeProfileId === "string" &&
    selectedProfiles.some((profile) => profile.id === source.settings?.activeProfileId)
      ? source.settings?.activeProfileId
      : selectedProfiles[0].id;

  const compareScenarios = normalizeCompare(source.compareScenarios);

  return {
    schemaVersion: 1,
    profiles: selectedProfiles,
    promptPresets: normalizePromptPresets(source.promptPresets),
    chatSessions: normalizeChatSessions(source.chatSessions),
    compareScenarios:
      compareScenarios.length > 0
        ? compareScenarios
        : [createDefaultScenario(selectedProfiles[0].defaultModel ?? "")],
    runHistory: normalizeHistory(source.runHistory),
    modelCache: normalizeModelCache(source.modelCache),
    settings: {
      activeProfileId,
      compareConcurrency: Math.max(1, Math.min(10, coerceNumber(source.settings?.compareConcurrency, 3))),
    },
  };
}

export function loadAppState(): AppState {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    if (!value) {
      return emptyState();
    }
    const parsed = JSON.parse(value);
    return normalizeImportedState(parsed);
  } catch (_error) {
    return emptyState();
  }
}

export function saveAppState(state: AppState): { ok: boolean; error?: string } {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}
