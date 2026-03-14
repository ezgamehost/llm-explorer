import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  MAX_HISTORY_ITEMS,
  MAX_HISTORY_OUTPUT_CHARS,
  createDefaultProfile,
  createDefaultScenario,
  createId,
  defaultGenerationParams,
  loadAppState,
  normalizeImportedState,
  nowIso,
  saveAppState,
} from "./state";
import type {
  AppState,
  ChatSession,
  CompareScenario,
  EndpointProfile,
  GenerationParams,
  HeaderKV,
  PromptPreset,
  RunCancelledEvent,
  RunCompletedEvent,
  RunDeltaEvent,
  RunErrorEvent,
  RunMode,
  RunOutcome,
  StreamRunRequest,
  TokenUsage,
} from "./types";
import "./styles.css";

type TabKey = "single" | "chat" | "compare" | "history" | "settings";

type FetchModelsResponse = {
  models: string[];
  modelsUrl: string;
};

type RunController = {
  output: string;
  onDelta?: (delta: string, full: string) => void;
  resolve: (value: RunOutcome) => void;
};

type CompareResult = {
  status: "idle" | "running" | "completed" | "error" | "cancelled";
  output: string;
  latencyMs?: number;
  usage?: TokenUsage;
  error?: string;
  detail?: string;
};

type ErrorScope = "single" | "chat" | "compare" | "settings" | "system";

type AppErrorEntry = {
  id: string;
  scope: ErrorScope;
  title: string;
  message: string;
  detail?: string;
  statusCode?: number;
  createdAt: string;
};

const MAX_UI_ERRORS = 8;
const SENSITIVE_HEADER_KEYS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);

const TAB_LABELS: Record<TabKey, string> = {
  single: "Single Run",
  chat: "Chat",
  compare: "Compare",
  history: "History",
  settings: "Settings",
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function toNumber(value: string, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function formatTime(ts: string): string {
  const date = new Date(ts);
  return date.toLocaleString();
}

function userFacingStatusMessage(statusCode?: number): string | null {
  if (!statusCode) {
    return null;
  }
  if (statusCode === 401 || statusCode === 403) {
    return "Authentication failed. Verify your keychain bearer token and endpoint permissions.";
  }
  if (statusCode === 404) {
    return "Endpoint not found. Check the full URL path.";
  }
  if (statusCode === 408) {
    return "The request timed out. Try again or lower response size.";
  }
  if (statusCode === 429) {
    return "Rate limit reached. Wait and retry.";
  }
  if (statusCode >= 500) {
    return "Upstream service error. Retry in a moment.";
  }
  return null;
}

function normalizeUnknownError(error: unknown): { message: string; detail?: string } {
  if (error instanceof Error) {
    return { message: error.message, detail: error.stack };
  }

  if (typeof error === "string") {
    const trimmed = error.trim();
    try {
      const parsed = JSON.parse(trimmed) as { message?: string; code?: string; detail?: string };
      if (parsed && typeof parsed === "object" && typeof parsed.message === "string") {
        return {
          message: parsed.message,
          detail:
            typeof parsed.detail === "string"
              ? parsed.detail
              : typeof parsed.code === "string"
                ? `Code: ${parsed.code}`
                : undefined,
        };
      }
    } catch (_error) {
      // Non-JSON string, use as-is.
    }
    return { message: trimmed };
  }

  return { message: String(error) };
}

function deriveModelsUrl(endpointUrl: string): string {
  const trimmed = endpointUrl.replace(/\/$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return `${trimmed.slice(0, -"/chat/completions".length)}/models`;
  }
  return `${trimmed}/models`;
}

function truncateForHistory(output: string): string {
  if (output.length <= MAX_HISTORY_OUTPUT_CHARS) {
    return output;
  }
  return `${output.slice(0, MAX_HISTORY_OUTPUT_CHARS)}\n\n[output truncated for local storage safety]`;
}

function sanitizeCustomHeaders(headers: HeaderKV[]): { headers: HeaderKV[]; removed: number } {
  const sanitized = headers.filter((header) => {
    const normalizedKey = header.key.trim().toLowerCase();
    return !(normalizedKey && SENSITIVE_HEADER_KEYS.has(normalizedKey));
  });

  return {
    headers: sanitized,
    removed: headers.length - sanitized.length,
  };
}

function App() {
  const [appState, setAppState] = useState<AppState>(() => loadAppState());
  const [keychainTokenDrafts, setKeychainTokenDrafts] = useState<Record<string, string>>({});
  const [keychainStoredTokens, setKeychainStoredTokens] = useState<Record<string, string>>({});
  const [keychainTokenLoading, setKeychainTokenLoading] = useState<Record<string, boolean>>({});
  const [keychainTokenSaving, setKeychainTokenSaving] = useState<Record<string, boolean>>({});
  const [activeTab, setActiveTab] = useState<TabKey>("single");
  const [toast, setToast] = useState<string>("");

  const [singleModel, setSingleModel] = useState<string>("");
  const [singleSystemPrompt, setSingleSystemPrompt] = useState<string>("You are a concise assistant.");
  const [singleUserPrompt, setSingleUserPrompt] = useState<string>("Summarize what this endpoint does.");
  const [singleParams, setSingleParams] = useState<GenerationParams>(() => defaultGenerationParams());
  const [singleOutput, setSingleOutput] = useState<string>("");
  const [singleStatus, setSingleStatus] = useState<CompareResult["status"]>("idle");
  const [singleLatency, setSingleLatency] = useState<number | undefined>();
  const [singleUsage, setSingleUsage] = useState<TokenUsage | undefined>();
  const [singleError, setSingleError] = useState<string>("");
  const [singleErrorDetail, setSingleErrorDetail] = useState<string>("");
  const [singleRunId, setSingleRunId] = useState<string | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<string>("");

  const [selectedChatSessionId, setSelectedChatSessionId] = useState<string>("");
  const [chatInput, setChatInput] = useState<string>("");
  const [chatStreamingOutput, setChatStreamingOutput] = useState<string>("");
  const [chatRunId, setChatRunId] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string>("");
  const [chatErrorDetail, setChatErrorDetail] = useState<string>("");

  const [compareResults, setCompareResults] = useState<Record<string, CompareResult>>({});
  const [compareRunIds, setCompareRunIds] = useState<Record<string, string>>({});
  const [isCompareRunning, setIsCompareRunning] = useState<boolean>(false);

  const [historyModeFilter, setHistoryModeFilter] = useState<RunMode | "all">("all");
  const [historyProfileFilter, setHistoryProfileFilter] = useState<string>("all");
  const [historyQuery, setHistoryQuery] = useState<string>("");

  const [settingsProfileId, setSettingsProfileId] = useState<string>("");
  const [errorFeed, setErrorFeed] = useState<AppErrorEntry[]>([]);
  const [eventBridgeReady, setEventBridgeReady] = useState<boolean>(false);

  const controllersRef = useRef<Record<string, RunController>>({});
  const compareRunIdsRef = useRef<Record<string, string>>({});
  const compareBatchCancelledRef = useRef<boolean>(false);
  const storageFailureShownRef = useRef<boolean>(false);
  const listenersReadyRef = useRef<boolean>(false);

  const activeProfile = useMemo(() => {
    const id = appState.settings.activeProfileId;
    return appState.profiles.find((profile) => profile.id === id) ?? appState.profiles[0] ?? null;
  }, [appState.profiles, appState.settings.activeProfileId]);

  const selectedChat = useMemo(() => {
    return appState.chatSessions.find((session) => session.id === selectedChatSessionId) ?? null;
  }, [appState.chatSessions, selectedChatSessionId]);

  const activeModels = useMemo(() => {
    if (!activeProfile) {
      return [];
    }
    return appState.modelCache[activeProfile.id] ?? [];
  }, [activeProfile, appState.modelCache]);

  const filteredHistory = useMemo(() => {
    const query = historyQuery.trim().toLowerCase();

    return appState.runHistory.filter((entry) => {
      if (historyModeFilter !== "all" && entry.mode !== historyModeFilter) {
        return false;
      }

      if (historyProfileFilter !== "all" && entry.profileId !== historyProfileFilter) {
        return false;
      }

      if (!query) {
        return true;
      }

      return [entry.model, entry.systemPrompt, entry.userPrompt, entry.output, entry.error?.message]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(query);
    });
  }, [appState.runHistory, historyModeFilter, historyProfileFilter, historyQuery]);
  const hasActiveCompareRuns = Object.keys(compareRunIds).length > 0;

  const pushAppError = (
    scope: ErrorScope,
    title: string,
    message: string,
    options?: { detail?: string; statusCode?: number; toast?: boolean }
  ) => {
    const fallback = userFacingStatusMessage(options?.statusCode);
    const displayMessage = fallback ?? message;

    setErrorFeed((prev) =>
      [
        {
          id: createId(),
          scope,
          title,
          message: displayMessage,
          detail: options?.detail,
          statusCode: options?.statusCode,
          createdAt: nowIso(),
        },
        ...prev,
      ].slice(0, MAX_UI_ERRORS)
    );

    if (options?.toast !== false) {
      setToast(displayMessage);
    }
  };

  const setTokenLoading = (profileId: string, value: boolean) => {
    setKeychainTokenLoading((prev) => ({ ...prev, [profileId]: value }));
  };

  const setTokenSaving = (profileId: string, value: boolean) => {
    setKeychainTokenSaving((prev) => ({ ...prev, [profileId]: value }));
  };

  const loadKeychainToken = async (profileId: string, options?: { toast?: boolean }) => {
    setTokenLoading(profileId, true);
    try {
      const token = await invoke<string | null>("get_bearer_token", { profileId });
      const normalized = token ?? "";
      setKeychainStoredTokens((prev) => ({ ...prev, [profileId]: normalized }));
      setKeychainTokenDrafts((prev) => ({ ...prev, [profileId]: normalized }));
      if (options?.toast) {
        setToast(
          normalized ? "Loaded bearer token from system keychain." : "No bearer token stored in system keychain."
        );
      }
    } catch (error) {
      const normalizedError = normalizeUnknownError(error);
      pushAppError("settings", "Token Load Failed", normalizedError.message, {
        detail: normalizedError.detail,
      });
    } finally {
      setTokenLoading(profileId, false);
    }
  };

  const saveKeychainToken = async (profileId: string) => {
    const token = (keychainTokenDrafts[profileId] ?? "").trim();
    if (!token) {
      pushAppError("settings", "Token Save Failed", "Bearer token cannot be empty.");
      return;
    }

    setTokenSaving(profileId, true);
    try {
      await invoke("set_bearer_token", { profileId, token });
      setKeychainStoredTokens((prev) => ({ ...prev, [profileId]: token }));
      setToast("Bearer token saved to system keychain.");
    } catch (error) {
      const normalizedError = normalizeUnknownError(error);
      pushAppError("settings", "Token Save Failed", normalizedError.message, {
        detail: normalizedError.detail,
      });
    } finally {
      setTokenSaving(profileId, false);
    }
  };

  const clearKeychainToken = async (profileId: string) => {
    setTokenSaving(profileId, true);
    try {
      await invoke("clear_bearer_token", { profileId });
      setKeychainStoredTokens((prev) => ({ ...prev, [profileId]: "" }));
      setKeychainTokenDrafts((prev) => ({ ...prev, [profileId]: "" }));
      setToast("Bearer token removed from system keychain.");
    } catch (error) {
      const normalizedError = normalizeUnknownError(error);
      pushAppError("settings", "Token Clear Failed", normalizedError.message, {
        detail: normalizedError.detail,
      });
    } finally {
      setTokenSaving(profileId, false);
    }
  };

  useEffect(() => {
    compareRunIdsRef.current = compareRunIds;
  }, [compareRunIds]);

  useEffect(() => {
    const handle = window.setTimeout(() => {
      const result = saveAppState(appState);
      if (!result.ok) {
        if (!storageFailureShownRef.current) {
          pushAppError(
            "system",
            "Local Persistence Failed",
            "Failed to persist local state. History may be too large.",
            {
              detail: result.error,
              toast: true,
            }
          );
          storageFailureShownRef.current = true;
        }
      } else {
        storageFailureShownRef.current = false;
      }
    }, 120);

    return () => window.clearTimeout(handle);
  }, [appState]);

  useEffect(() => {
    if (!toast) {
      return;
    }
    const timer = window.setTimeout(() => setToast(""), 3500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!activeProfile) {
      return;
    }

    setSingleModel((prev) => prev || activeProfile.defaultModel || "");
    setSingleParams((prev) => ({ ...activeProfile.defaultParams, ...prev, stream: true }));

    if (!settingsProfileId) {
      setSettingsProfileId(activeProfile.id);
    }
  }, [activeProfile, settingsProfileId]);

  useEffect(() => {
    if (selectedChatSessionId) {
      const stillExists = appState.chatSessions.some((session) => session.id === selectedChatSessionId);
      if (stillExists) {
        return;
      }
    }

    setSelectedChatSessionId(appState.chatSessions[0]?.id ?? "");
  }, [appState.chatSessions, selectedChatSessionId]);

  useEffect(() => {
    if (!settingsProfileId || appState.profiles.some((profile) => profile.id === settingsProfileId)) {
      return;
    }
    setSettingsProfileId(appState.profiles[0]?.id ?? "");
  }, [appState.profiles, settingsProfileId]);

  useEffect(() => {
    if (!settingsProfileId) {
      return;
    }
    void loadKeychainToken(settingsProfileId);
  }, [settingsProfileId]);

  useEffect(() => {
    if (!appState.profiles.length) {
      return;
    }

    const activeId = appState.settings.activeProfileId;
    if (activeId && appState.profiles.some((profile) => profile.id === activeId)) {
      return;
    }

    const fallbackId = appState.profiles[0].id;
    setAppState((prev) => ({
      ...prev,
      settings: {
        ...prev.settings,
        activeProfileId: fallbackId,
      },
    }));
  }, [appState.profiles, appState.settings.activeProfileId]);

  useEffect(() => {
    let disposed = false;
    let unlisteners: Array<() => void> = [];
    listenersReadyRef.current = false;
    setEventBridgeReady(false);

    const bind = async () => {
      const deltaUnlisten = await listen<RunDeltaEvent>("llm://run-delta", (event) => {
        const payload = event.payload;
        const controller = controllersRef.current[payload.runId];
        if (!controller) {
          return;
        }

        controller.output += payload.delta;
        controller.onDelta?.(payload.delta, controller.output);
      });

      const completeUnlisten = await listen<RunCompletedEvent>("llm://run-completed", (event) => {
        const payload = event.payload;
        const controller = controllersRef.current[payload.runId];
        if (!controller) {
          return;
        }

        delete controllersRef.current[payload.runId];
        controller.resolve({
          runId: payload.runId,
          status: "completed",
          output: payload.output,
          latencyMs: payload.latencyMs,
          usage: payload.usage,
          statusCode: payload.statusCode,
        });
      });

      const errorUnlisten = await listen<RunErrorEvent>("llm://run-error", (event) => {
        const payload = event.payload;
        const controller = controllersRef.current[payload.runId];
        if (!controller) {
          return;
        }

        const fallbackMessage = userFacingStatusMessage(payload.statusCode) ?? payload.message;
        delete controllersRef.current[payload.runId];
        controller.resolve({
          runId: payload.runId,
          status: "error",
          output: controller.output,
          statusCode: payload.statusCode,
          error: {
            message: fallbackMessage,
            detail: payload.body,
            code: payload.statusCode ? `HTTP_${payload.statusCode}` : undefined,
          },
        });
      });

      const cancelledUnlisten = await listen<RunCancelledEvent>("llm://run-cancelled", (event) => {
        const payload = event.payload;
        const controller = controllersRef.current[payload.runId];
        if (!controller) {
          return;
        }

        delete controllersRef.current[payload.runId];
        controller.resolve({
          runId: payload.runId,
          status: "cancelled",
          output: controller.output,
        });
      });

      unlisteners = [deltaUnlisten, completeUnlisten, errorUnlisten, cancelledUnlisten];
      listenersReadyRef.current = true;
      setEventBridgeReady(true);
      if (disposed) {
        unlisteners.forEach((fn) => fn());
      }
    };

    void bind().catch((error: unknown) => {
      const normalizedError = normalizeUnknownError(error);
      pushAppError("system", "Event Listener Init Failed", normalizedError.message, {
        detail: normalizedError.detail,
      });
      listenersReadyRef.current = false;
      setEventBridgeReady(false);
    });

    return () => {
      disposed = true;
      listenersReadyRef.current = false;
      setEventBridgeReady(false);
      unlisteners.forEach((fn) => fn());
    };
  }, []);

  const pushHistory = (
    mode: RunMode,
    input: {
      profileId: string;
      model: string;
      systemPrompt: string;
      userPrompt: string;
      output: string;
      status: "completed" | "error" | "cancelled";
      latencyMs?: number;
      usage?: TokenUsage;
      error?: string;
      errorDetail?: string;
    }
  ) => {
    const normalizedOutput = truncateForHistory(input.output);
    setAppState((prev) => ({
      ...prev,
      runHistory: [{
        id: createId(),
        mode,
        profileId: input.profileId,
        model: input.model,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
        output: normalizedOutput,
        status: input.status,
        latencyMs: input.latencyMs,
        usage: input.usage,
        error: input.error
          ? {
              type: input.status,
              message: input.error,
              detail: input.errorDetail,
            }
          : undefined,
        createdAt: nowIso(),
      }, ...prev.runHistory].slice(0, MAX_HISTORY_ITEMS),
    }));
  };

  const startRun = (
    request: Omit<StreamRunRequest, "runId">,
    onDelta?: (delta: string, full: string) => void
  ): { runId: string; promise: Promise<RunOutcome> } => {
    const runId = createId();

    if (!listenersReadyRef.current) {
      return {
        runId,
        promise: Promise.resolve({
          runId,
          status: "error",
          output: "",
          error: {
            message: "Run event bridge is still initializing. Try again in a moment.",
          },
        }),
      };
    }

    const promise = new Promise<RunOutcome>((resolve) => {
      controllersRef.current[runId] = {
        output: "",
        onDelta,
        resolve,
      };

      void invoke("start_stream_run", {
        req: {
          runId,
          profileId: request.profileId,
          endpointUrl: request.endpointUrl,
          model: request.model,
          messages: request.messages,
          customHeaders: request.customHeaders,
          params: request.params,
        },
      }).catch((error: unknown) => {
        const controller = controllersRef.current[runId];
        if (!controller) {
          return;
        }

        const normalizedError = normalizeUnknownError(error);
        delete controllersRef.current[runId];
        controller.resolve({
          runId,
          status: "error",
          output: controller.output,
          error: {
            message: normalizedError.message,
            detail: normalizedError.detail,
          },
        });
      });
    });

    return { runId, promise };
  };

  const cancelRun = async (runId: string | null) => {
    if (!runId) {
      return;
    }

    try {
      await invoke("cancel_stream_run", { runId });
    } catch (error) {
      const normalizedError = normalizeUnknownError(error);
      pushAppError("system", "Cancel Failed", normalizedError.message, {
        detail: normalizedError.detail,
      });
    }
  };

  const updateProfile = (profileId: string, updater: (profile: EndpointProfile) => EndpointProfile) => {
    setAppState((prev) => ({
      ...prev,
      profiles: prev.profiles.map((profile) =>
        profile.id === profileId ? updater({ ...profile, updatedAt: nowIso() }) : profile
      ),
    }));
  };

  const setProfileHeaders = (profileId: string, headers: HeaderKV[]) => {
    const { headers: sanitized, removed } = sanitizeCustomHeaders(headers);
    updateProfile(profileId, (profile) => ({
      ...profile,
      customHeaders: sanitized,
    }));
    if (removed > 0) {
      pushAppError(
        "settings",
        "Sensitive Header Blocked",
        "Authorization/Cookie headers are blocked in custom headers. Use the Bearer Token field."
      );
    }
  };

  const addProfile = () => {
    const profile = createDefaultProfile();
    setAppState((prev) => ({
      ...prev,
      profiles: [...prev.profiles, profile],
      settings: {
        ...prev.settings,
        activeProfileId: profile.id,
      },
    }));
    setSettingsProfileId(profile.id);
    setToast("Created a new endpoint profile.");
  };

  const removeProfile = (profileId: string) => {
    if (appState.profiles.length <= 1) {
      setToast("At least one profile is required.");
      return;
    }

    const nextProfiles = appState.profiles.filter((profile) => profile.id !== profileId);
    const nextActive =
      appState.settings.activeProfileId === profileId ? nextProfiles[0]?.id : appState.settings.activeProfileId;

    setAppState((prev) => ({
      ...prev,
      profiles: nextProfiles,
      settings: {
        ...prev.settings,
        activeProfileId: nextActive,
      },
      chatSessions: prev.chatSessions.filter((session) => session.profileId !== profileId),
      runHistory: prev.runHistory.filter((entry) => entry.profileId !== profileId),
    }));

    setKeychainStoredTokens((prev) => {
      const clone = { ...prev };
      delete clone[profileId];
      return clone;
    });
    setKeychainTokenDrafts((prev) => {
      const clone = { ...prev };
      delete clone[profileId];
      return clone;
    });
    setKeychainTokenLoading((prev) => {
      const clone = { ...prev };
      delete clone[profileId];
      return clone;
    });
    setKeychainTokenSaving((prev) => {
      const clone = { ...prev };
      delete clone[profileId];
      return clone;
    });

    void invoke("clear_bearer_token", { profileId }).catch((error: unknown) => {
      const normalizedError = normalizeUnknownError(error);
      pushAppError("settings", "Token Cleanup Failed", normalizedError.message, {
        detail: normalizedError.detail,
        toast: false,
      });
    });

    setToast("Profile removed.");
  };

  const fetchModels = async (profile: EndpointProfile) => {
    try {
      const response = await invoke<FetchModelsResponse>("fetch_models", {
        req: {
          profileId: profile.id,
          endpointUrl: profile.endpointUrl,
          modelsUrlOverride: profile.modelsUrlOverride || undefined,
          customHeaders: profile.customHeaders,
        },
      });

      const uniqueModels = Array.from(new Set(response.models)).sort();

      setAppState((prev) => ({
        ...prev,
        modelCache: {
          ...prev.modelCache,
          [profile.id]: uniqueModels,
        },
        profiles: prev.profiles.map((candidate) =>
          candidate.id === profile.id
            ? {
                ...candidate,
                defaultModel: candidate.defaultModel || uniqueModels[0] || "",
                updatedAt: nowIso(),
              }
            : candidate
        ),
      }));

      setToast(`Loaded ${uniqueModels.length} models from ${response.modelsUrl}`);
      setSingleModel((prev) => prev || uniqueModels[0] || "");
    } catch (error) {
      const normalizedError = normalizeUnknownError(error);
      pushAppError("settings", "Model Fetch Failed", normalizedError.message, {
        detail: normalizedError.detail,
      });
    }
  };

  const runSingle = async () => {
    if (!activeProfile) {
      setToast("No active profile selected.");
      return;
    }

    if (!singleModel.trim()) {
      setToast("Model is required.");
      return;
    }

    if (!singleUserPrompt.trim()) {
      setToast("User prompt is required.");
      return;
    }

    setSingleOutput("");
    setSingleStatus("running");
    setSingleError("");
    setSingleErrorDetail("");
    setSingleLatency(undefined);
    setSingleUsage(undefined);

    const requestMessages: StreamRunRequest["messages"] = [];
    if (singleSystemPrompt.trim()) {
      requestMessages.push({ role: "system", content: singleSystemPrompt });
    }
    requestMessages.push({ role: "user", content: singleUserPrompt });

    const run = startRun(
      {
        profileId: activeProfile.id,
        endpointUrl: activeProfile.endpointUrl,
        model: singleModel,
        messages: requestMessages,
        customHeaders: activeProfile.customHeaders,
        params: {
          temperature: singleParams.temperature,
          maxTokens: Math.round(singleParams.maxTokens),
          topP: singleParams.topP,
          presencePenalty: singleParams.presencePenalty,
          frequencyPenalty: singleParams.frequencyPenalty,
        },
      },
      (_delta, full) => {
        setSingleOutput(full);
      }
    );

    setSingleRunId(run.runId);
    const outcome = await run.promise;

    setSingleRunId(null);
    setSingleOutput(outcome.output);
    setSingleLatency(outcome.latencyMs);
    setSingleUsage(outcome.usage);

    if (outcome.status === "error") {
      setSingleStatus("error");
      setSingleError(outcome.error?.message ?? "Request failed");
      setSingleErrorDetail(outcome.error?.detail ?? "");
      pushAppError("single", "Single Run Failed", outcome.error?.message ?? "Request failed", {
        detail: outcome.error?.detail,
        statusCode: outcome.statusCode,
      });
    } else if (outcome.status === "cancelled") {
      setSingleStatus("cancelled");
    } else {
      setSingleStatus("completed");
    }

    pushHistory("single", {
      profileId: activeProfile.id,
      model: singleModel,
      systemPrompt: singleSystemPrompt,
      userPrompt: singleUserPrompt,
      output: outcome.output,
      status: outcome.status,
      latencyMs: outcome.latencyMs,
      usage: outcome.usage,
      error: outcome.error?.message,
      errorDetail: outcome.error?.detail,
    });
  };

  const savePreset = () => {
    const name = window.prompt("Preset name", `Preset ${appState.promptPresets.length + 1}`)?.trim();
    if (!name) {
      return;
    }

    const preset: PromptPreset = {
      id: createId(),
      name,
      systemPrompt: singleSystemPrompt,
      userPromptTemplate: singleUserPrompt,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };

    setAppState((prev) => ({
      ...prev,
      promptPresets: [preset, ...prev.promptPresets],
    }));
    setSelectedPresetId(preset.id);
    setToast(`Saved preset: ${preset.name}`);
  };

  const applyPreset = (presetId: string) => {
    setSelectedPresetId(presetId);
    const preset = appState.promptPresets.find((candidate) => candidate.id === presetId);
    if (!preset) {
      return;
    }

    setSingleSystemPrompt(preset.systemPrompt);
    setSingleUserPrompt(preset.userPromptTemplate);
  };

  const upsertChatSession = (sessionId: string, updater: (session: ChatSession) => ChatSession) => {
    setAppState((prev) => ({
      ...prev,
      chatSessions: prev.chatSessions.map((session) => (session.id === sessionId ? updater(session) : session)),
    }));
  };

  const createChatSession = () => {
    if (!activeProfile) {
      setToast("No active profile selected.");
      return;
    }

    const session: ChatSession = {
      id: createId(),
      title: `Chat ${appState.chatSessions.length + 1}`,
      profileId: activeProfile.id,
      model: activeProfile.defaultModel || singleModel || "",
      systemPrompt: "You are a helpful assistant.",
      messages: [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };

    setAppState((prev) => ({
      ...prev,
      chatSessions: [session, ...prev.chatSessions],
    }));
    setSelectedChatSessionId(session.id);
    setActiveTab("chat");
  };

  const sendChat = async () => {
    if (!selectedChat || !chatInput.trim()) {
      return;
    }

    if (!selectedChat.model.trim()) {
      const message = "Model is required for chat.";
      setChatError(message);
      setChatErrorDetail("");
      pushAppError("chat", "Chat Validation Failed", message);
      return;
    }

    const profile = appState.profiles.find((candidate) => candidate.id === selectedChat.profileId);
    if (!profile) {
      setToast("This chat session references a removed profile.");
      return;
    }

    const userMessage = {
      id: createId(),
      role: "user" as const,
      content: chatInput,
      createdAt: nowIso(),
    };

    const nextMessages = [...selectedChat.messages, userMessage];

    upsertChatSession(selectedChat.id, (session) => ({
      ...session,
      messages: nextMessages,
      updatedAt: nowIso(),
    }));

    setChatInput("");
    setChatStreamingOutput("");
    setChatError("");
    setChatErrorDetail("");

    const streamMessages: StreamRunRequest["messages"] = [];
    if (selectedChat.systemPrompt.trim()) {
      streamMessages.push({ role: "system", content: selectedChat.systemPrompt });
    }
    nextMessages.forEach((message) => {
      streamMessages.push({ role: message.role, content: message.content });
    });

    const run = startRun(
      {
        profileId: profile.id,
        endpointUrl: profile.endpointUrl,
        model: selectedChat.model,
        messages: streamMessages,
        customHeaders: profile.customHeaders,
        params: {
          temperature: profile.defaultParams.temperature,
          maxTokens: Math.round(profile.defaultParams.maxTokens),
          topP: profile.defaultParams.topP,
          presencePenalty: profile.defaultParams.presencePenalty,
          frequencyPenalty: profile.defaultParams.frequencyPenalty,
        },
      },
      (_delta, full) => {
        setChatStreamingOutput(full);
      }
    );

    setChatRunId(run.runId);
    const outcome = await run.promise;
    setChatRunId(null);

    if (outcome.status === "completed") {
      const assistantMessage = {
        id: createId(),
        role: "assistant" as const,
        content: outcome.output,
        createdAt: nowIso(),
      };

      upsertChatSession(selectedChat.id, (session) => ({
        ...session,
        messages: [...session.messages, assistantMessage],
        updatedAt: nowIso(),
      }));
    } else if (outcome.status === "error") {
      const message = outcome.error?.message ?? "Unknown error";
      setChatError(message);
      setChatErrorDetail(outcome.error?.detail ?? "");
      pushAppError("chat", "Chat Request Failed", message, {
        detail: outcome.error?.detail,
        statusCode: outcome.statusCode,
      });
    }

    pushHistory("chat", {
      profileId: profile.id,
      model: selectedChat.model,
      systemPrompt: selectedChat.systemPrompt,
      userPrompt: userMessage.content,
      output: outcome.output,
      status: outcome.status,
      latencyMs: outcome.latencyMs,
      usage: outcome.usage,
      error: outcome.error?.message,
      errorDetail: outcome.error?.detail,
    });

    setChatStreamingOutput("");
  };

  const updateScenario = (scenarioId: string, updater: (scenario: CompareScenario) => CompareScenario) => {
    setAppState((prev) => ({
      ...prev,
      compareScenarios: prev.compareScenarios.map((scenario) =>
        scenario.id === scenarioId ? updater(scenario) : scenario
      ),
    }));
  };

  const runCompareScenario = async (scenario: CompareScenario, profile: EndpointProfile) => {
    if (compareRunIdsRef.current[scenario.id]) {
      return;
    }

    if (!scenario.model.trim()) {
      const message = "Model is required for compare scenarios.";
      setCompareResults((prev) => ({
        ...prev,
        [scenario.id]: {
          status: "error",
          output: "",
          error: message,
        },
      }));
      pushAppError("compare", "Compare Validation Failed", message, { toast: false });
      return;
    }

    if (!scenario.userPrompt.trim()) {
      const message = "User prompt is required for compare scenarios.";
      setCompareResults((prev) => ({
        ...prev,
        [scenario.id]: {
          status: "error",
          output: "",
          error: message,
        },
      }));
      pushAppError("compare", "Compare Validation Failed", message, { toast: false });
      return;
    }

    setCompareResults((prev) => ({
      ...prev,
      [scenario.id]: {
        status: "running",
        output: "",
      },
    }));

    const requestMessages: StreamRunRequest["messages"] = [];
    if (scenario.systemPrompt.trim()) {
      requestMessages.push({ role: "system", content: scenario.systemPrompt });
    }
    requestMessages.push({ role: "user", content: scenario.userPrompt });

    const run = startRun(
      {
        profileId: profile.id,
        endpointUrl: profile.endpointUrl,
        model: scenario.model,
        messages: requestMessages,
        customHeaders: profile.customHeaders,
        params: {
          temperature: profile.defaultParams.temperature,
          maxTokens: Math.round(profile.defaultParams.maxTokens),
          topP: profile.defaultParams.topP,
          presencePenalty: profile.defaultParams.presencePenalty,
          frequencyPenalty: profile.defaultParams.frequencyPenalty,
        },
      },
      (_delta, full) => {
        setCompareResults((prev) => ({
          ...prev,
          [scenario.id]: {
            ...(prev[scenario.id] ?? { status: "running" as const }),
            status: "running",
            output: full,
          },
        }));
      }
    );

    setCompareRunIds((prev) => ({
      ...prev,
      [scenario.id]: run.runId,
    }));

    const outcome = await run.promise;

    setCompareRunIds((prev) => {
      const clone = { ...prev };
      delete clone[scenario.id];
      return clone;
    });

    setCompareResults((prev) => ({
      ...prev,
      [scenario.id]: {
        status: outcome.status,
        output: outcome.output,
        latencyMs: outcome.latencyMs,
        usage: outcome.usage,
        error: outcome.error?.message,
        detail: outcome.error?.detail,
      },
    }));

    if (outcome.status === "error") {
      pushAppError(
        "compare",
        `Compare Scenario Failed: ${scenario.label || scenario.model || "Unnamed"}`,
        outcome.error?.message ?? "Scenario failed",
        {
          detail: outcome.error?.detail,
          statusCode: outcome.statusCode,
          toast: false,
        }
      );
    }

    pushHistory("compare", {
      profileId: profile.id,
      model: scenario.model,
      systemPrompt: scenario.systemPrompt,
      userPrompt: scenario.userPrompt,
      output: outcome.output,
      status: outcome.status,
      latencyMs: outcome.latencyMs,
      usage: outcome.usage,
      error: outcome.error?.message,
      errorDetail: outcome.error?.detail,
    });
  };

  const runCompareAll = async () => {
    if (!activeProfile) {
      setToast("No active profile selected.");
      return;
    }

    if (Object.keys(compareRunIdsRef.current).length > 0) {
      setToast("Cancel active scenario runs before starting Run All.");
      return;
    }

    if (!appState.compareScenarios.length) {
      setToast("Add at least one compare scenario.");
      return;
    }

    setIsCompareRunning(true);
    setCompareResults({});
    compareBatchCancelledRef.current = false;

    const queue = [...appState.compareScenarios];
    const concurrency = clamp(appState.settings.compareConcurrency, 1, 10);
    let cursor = 0;

    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (cursor < queue.length && !compareBatchCancelledRef.current) {
        const scenario = queue[cursor];
        cursor += 1;

        if (compareBatchCancelledRef.current) {
          break;
        }
        await runCompareScenario(scenario, activeProfile);
      }
    });

    await Promise.all(workers);
    setIsCompareRunning(false);
    setToast(compareBatchCancelledRef.current ? "Compare run cancelled." : "Compare run complete.");
    compareBatchCancelledRef.current = false;
  };

  const exportState = () => {
    const payload = JSON.stringify(appState, null, 2);
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `llm-explorer-export-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const importState = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const normalized = normalizeImportedState(parsed);

      const backup = JSON.stringify(appState, null, 2);
      const backupBlob = new Blob([backup], { type: "application/json" });
      const backupUrl = URL.createObjectURL(backupBlob);
      const backupAnchor = document.createElement("a");
      backupAnchor.href = backupUrl;
      backupAnchor.download = `llm-explorer-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      backupAnchor.click();
      URL.revokeObjectURL(backupUrl);

      setAppState(normalized);
      const nextSettingsProfileId = normalized.settings.activeProfileId ?? normalized.profiles[0]?.id ?? "";
      setSettingsProfileId(nextSettingsProfileId);
      setKeychainTokenDrafts({});
      setKeychainStoredTokens({});
      setKeychainTokenLoading({});
      setKeychainTokenSaving({});
      if (nextSettingsProfileId) {
        void loadKeychainToken(nextSettingsProfileId);
      }
      setToast("Imported configuration and history. Keychain credentials are managed separately.");
    } catch (error) {
      const normalizedError = normalizeUnknownError(error);
      pushAppError("settings", "Import Failed", normalizedError.message, {
        detail: normalizedError.detail,
      });
    }
  };

  return (
    <div class="app-shell">
      <header class="app-header">
        <div class="brand-row">
          <img src="/logo.red.svg" alt="Logo" class="brand-logo" />
          <div>
            <h1>LLM Explorer</h1>
            <p>Cloudflare AI Gateway prompt lab</p>
          </div>
        </div>
        <div class="header-actions">
          <span class="pill">Streaming Only</span>
          <span class="pill">System Keychain Token</span>
        </div>
      </header>

      <nav class="tab-bar">
        {(Object.keys(TAB_LABELS) as TabKey[]).map((tab) => (
          <button
            key={tab}
            class={tab === activeTab ? "tab-button active" : "tab-button"}
            onClick={() => setActiveTab(tab)}
          >
            {TAB_LABELS[tab]}
          </button>
        ))}
      </nav>

      {errorFeed.length > 0 && (
        <section class="card error-feed">
          <div class="card-header compact">
            <h3>Recent Errors</h3>
            <button class="secondary" onClick={() => setErrorFeed([])}>
              Clear
            </button>
          </div>
          <div class="error-feed-list">
            {errorFeed.map((entry) => (
              <article class="error-panel" key={entry.id}>
                <div class="error-panel-header">
                  <div>
                    <strong>{entry.title}</strong>
                    <p>
                      {entry.scope} · {formatTime(entry.createdAt)}
                      {entry.statusCode ? ` · HTTP ${entry.statusCode}` : ""}
                    </p>
                  </div>
                  <button
                    class="danger"
                    onClick={() =>
                      setErrorFeed((prev) => prev.filter((candidate) => candidate.id !== entry.id))
                    }
                  >
                    Dismiss
                  </button>
                </div>
                <p class="error-text">{entry.message}</p>
                {entry.detail && (
                  <details>
                    <summary>Details</summary>
                    <pre>{entry.detail}</pre>
                  </details>
                )}
              </article>
            ))}
          </div>
        </section>
      )}

      <main class="app-main">
        {activeTab === "single" && (
          <section class="card">
            <div class="card-header">
              <h2>Single Run</h2>
              <div class="row-actions">
                <button class="secondary" onClick={savePreset}>
                  Save Preset
                </button>
                <select
                  value={selectedPresetId}
                  onChange={(event) => applyPreset((event.currentTarget as HTMLSelectElement).value)}
                >
                  <option value="">Apply preset</option>
                  {appState.promptPresets.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div class="grid two">
              <label>
                <span>Profile</span>
                <select
                  value={activeProfile?.id ?? ""}
                  onChange={(event) => {
                    const nextId = (event.currentTarget as HTMLSelectElement).value;
                    setAppState((prev) => ({
                      ...prev,
                      settings: { ...prev.settings, activeProfileId: nextId },
                    }));
                  }}
                >
                  {appState.profiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <span>Model</span>
                <input
                  list="single-models"
                  value={singleModel}
                  onInput={(event) => setSingleModel((event.currentTarget as HTMLInputElement).value)}
                />
                <datalist id="single-models">
                  {activeModels.map((model) => (
                    <option key={model} value={model} />
                  ))}
                </datalist>
              </label>
            </div>

            <div class="grid two">
              <label>
                <span>System Prompt</span>
                <textarea
                  rows={7}
                  value={singleSystemPrompt}
                  onInput={(event) =>
                    setSingleSystemPrompt((event.currentTarget as HTMLTextAreaElement).value)
                  }
                />
              </label>

              <label>
                <span>User Prompt</span>
                <textarea
                  rows={7}
                  value={singleUserPrompt}
                  onInput={(event) => setSingleUserPrompt((event.currentTarget as HTMLTextAreaElement).value)}
                />
              </label>
            </div>

            <div class="grid five">
              <label>
                <span>Temperature</span>
                <input
                  type="number"
                  step="0.1"
                  value={singleParams.temperature}
                  onInput={(event) =>
                    setSingleParams((prev) => ({
                      ...prev,
                      temperature: clamp(
                        toNumber((event.currentTarget as HTMLInputElement).value, prev.temperature),
                        0,
                        2
                      ),
                    }))
                  }
                />
              </label>
              <label>
                <span>Max Tokens</span>
                <input
                  type="number"
                  step="1"
                  value={singleParams.maxTokens}
                  onInput={(event) =>
                    setSingleParams((prev) => ({
                      ...prev,
                      maxTokens: clamp(
                        toNumber((event.currentTarget as HTMLInputElement).value, prev.maxTokens),
                        1,
                        16000
                      ),
                    }))
                  }
                />
              </label>
              <label>
                <span>Top P</span>
                <input
                  type="number"
                  step="0.1"
                  value={singleParams.topP}
                  onInput={(event) =>
                    setSingleParams((prev) => ({
                      ...prev,
                      topP: clamp(
                        toNumber((event.currentTarget as HTMLInputElement).value, prev.topP),
                        0,
                        1
                      ),
                    }))
                  }
                />
              </label>
              <label>
                <span>Presence Penalty</span>
                <input
                  type="number"
                  step="0.1"
                  value={singleParams.presencePenalty}
                  onInput={(event) =>
                    setSingleParams((prev) => ({
                      ...prev,
                      presencePenalty: clamp(
                        toNumber((event.currentTarget as HTMLInputElement).value, prev.presencePenalty),
                        -2,
                        2
                      ),
                    }))
                  }
                />
              </label>
              <label>
                <span>Frequency Penalty</span>
                <input
                  type="number"
                  step="0.1"
                  value={singleParams.frequencyPenalty}
                  onInput={(event) =>
                    setSingleParams((prev) => ({
                      ...prev,
                      frequencyPenalty: clamp(
                        toNumber((event.currentTarget as HTMLInputElement).value, prev.frequencyPenalty),
                        -2,
                        2
                      ),
                    }))
                  }
                />
              </label>
            </div>

            <div class="row-actions">
              <button class="primary" disabled={singleStatus === "running" || !eventBridgeReady} onClick={runSingle}>
                {singleStatus === "running" ? "Running..." : "Run Prompt"}
              </button>
              <button class="secondary" disabled={!singleRunId} onClick={() => void cancelRun(singleRunId)}>
                Cancel
              </button>
              <span class="meta">Status: {singleStatus}</span>
              {singleLatency !== undefined && <span class="meta">Latency: {singleLatency}ms</span>}
              {singleUsage?.totalTokens !== undefined && (
                <span class="meta">Tokens: {singleUsage.totalTokens}</span>
              )}
            </div>

            {singleError && (
              <article class="error-panel inline">
                <strong>Single Run Error</strong>
                <p class="error-text">{singleError}</p>
                {singleErrorDetail && (
                  <details>
                    <summary>Details</summary>
                    <pre>{singleErrorDetail}</pre>
                  </details>
                )}
              </article>
            )}

            <label>
              <span>Response</span>
              <textarea rows={14} value={singleOutput} readOnly />
            </label>
          </section>
        )}

        {activeTab === "chat" && (
          <section class="chat-layout">
            <aside class="card chat-sidebar">
              <div class="card-header">
                <h2>Sessions</h2>
                <button class="primary" onClick={createChatSession}>
                  New Chat
                </button>
              </div>
              <div class="session-list">
                {appState.chatSessions.map((session) => (
                  <button
                    key={session.id}
                    class={session.id === selectedChatSessionId ? "session-item active" : "session-item"}
                    onClick={() => setSelectedChatSessionId(session.id)}
                  >
                    <span>{session.title}</span>
                    <small>{session.model}</small>
                  </button>
                ))}
                {!appState.chatSessions.length && <p class="empty">No sessions yet.</p>}
              </div>
            </aside>

            <div class="card chat-main">
              {!selectedChat && <p class="empty">Create or select a chat session.</p>}
              {selectedChat && (
                <>
                  <div class="card-header">
                    <h2>{selectedChat.title}</h2>
                    <div class="row-actions">
                      <label>
                        <span>Model</span>
                        <input
                          list="chat-models"
                          value={selectedChat.model}
                          onInput={(event) =>
                            upsertChatSession(selectedChat.id, (session) => ({
                              ...session,
                              model: (event.currentTarget as HTMLInputElement).value,
                              updatedAt: nowIso(),
                            }))
                          }
                        />
                        <datalist id="chat-models">
                          {(appState.modelCache[selectedChat.profileId] ?? []).map((model) => (
                            <option key={model} value={model} />
                          ))}
                        </datalist>
                      </label>
                    </div>
                  </div>

                  <label>
                    <span>System Prompt</span>
                    <textarea
                      rows={4}
                      value={selectedChat.systemPrompt}
                      onInput={(event) =>
                        upsertChatSession(selectedChat.id, (session) => ({
                          ...session,
                          systemPrompt: (event.currentTarget as HTMLTextAreaElement).value,
                          updatedAt: nowIso(),
                        }))
                      }
                    />
                  </label>

                  <div class="chat-thread">
                    {selectedChat.messages.map((message) => (
                      <article key={message.id} class={`chat-bubble ${message.role}`}>
                        <header>{message.role}</header>
                        <p>{message.content}</p>
                      </article>
                    ))}
                    {chatRunId && chatStreamingOutput && (
                      <article class="chat-bubble assistant">
                        <header>assistant (streaming)</header>
                        <p>{chatStreamingOutput}</p>
                      </article>
                    )}
                  </div>

                  <div class="row-actions">
                    <textarea
                      rows={3}
                      value={chatInput}
                      placeholder="Write your next user message"
                      onInput={(event) => setChatInput((event.currentTarget as HTMLTextAreaElement).value)}
                    />
                  </div>
                  <div class="row-actions">
                    <button
                      class="primary"
                      disabled={Boolean(chatRunId) || !eventBridgeReady}
                      onClick={() => void sendChat()}
                    >
                      {chatRunId ? "Streaming..." : "Send"}
                    </button>
                    <button class="secondary" disabled={!chatRunId} onClick={() => void cancelRun(chatRunId)}>
                      Cancel
                    </button>
                  </div>

                  {chatError && (
                    <article class="error-panel inline">
                      <strong>Chat Error</strong>
                      <p class="error-text">{chatError}</p>
                      {chatErrorDetail && (
                        <details>
                          <summary>Details</summary>
                          <pre>{chatErrorDetail}</pre>
                        </details>
                      )}
                    </article>
                  )}
                </>
              )}
            </div>
          </section>
        )}

        {activeTab === "compare" && (
          <section class="card">
            <div class="card-header">
              <h2>Compare</h2>
              <div class="row-actions">
                <button
                  class="secondary"
                  onClick={() => {
                    const defaultModel = activeProfile?.defaultModel || singleModel || "";
                    setAppState((prev) => ({
                      ...prev,
                      compareScenarios: [...prev.compareScenarios, createDefaultScenario(defaultModel)],
                    }));
                  }}
                >
                  Add Scenario
                </button>
                <button
                  class="primary"
                  disabled={isCompareRunning || hasActiveCompareRuns || !eventBridgeReady}
                  onClick={() => void runCompareAll()}
                >
                  {isCompareRunning ? "Running..." : "Run All"}
                </button>
                <button
                  class="secondary"
                  disabled={!Object.keys(compareRunIds).length}
                  onClick={() => {
                    compareBatchCancelledRef.current = true;
                    void Promise.all(Object.values(compareRunIdsRef.current).map((runId) => cancelRun(runId)));
                  }}
                >
                  Cancel All
                </button>
              </div>
            </div>

            <div class="compare-grid">
              {appState.compareScenarios.map((scenario) => {
                const result = compareResults[scenario.id] ?? { status: "idle", output: "" };
                return (
                  <article class="compare-card" key={scenario.id}>
                    <div class="card-header compact">
                      <input
                        value={scenario.label}
                        onInput={(event) =>
                          updateScenario(scenario.id, (current) => ({
                            ...current,
                            label: (event.currentTarget as HTMLInputElement).value,
                          }))
                        }
                      />
                      <button
                        class="danger"
                        onClick={() =>
                          setAppState((prev) => ({
                            ...prev,
                            compareScenarios: prev.compareScenarios.filter(
                              (current) => current.id !== scenario.id
                            ),
                          }))
                        }
                      >
                        Remove
                      </button>
                    </div>

                    <label>
                      <span>Model</span>
                      <input
                        list="compare-models"
                        value={scenario.model}
                        onInput={(event) =>
                          updateScenario(scenario.id, (current) => ({
                            ...current,
                            model: (event.currentTarget as HTMLInputElement).value,
                          }))
                        }
                      />
                    </label>

                    <label>
                      <span>System Prompt</span>
                      <textarea
                        rows={4}
                        value={scenario.systemPrompt}
                        onInput={(event) =>
                          updateScenario(scenario.id, (current) => ({
                            ...current,
                            systemPrompt: (event.currentTarget as HTMLTextAreaElement).value,
                          }))
                        }
                      />
                    </label>

                    <label>
                      <span>User Prompt</span>
                      <textarea
                        rows={4}
                        value={scenario.userPrompt}
                        onInput={(event) =>
                          updateScenario(scenario.id, (current) => ({
                            ...current,
                            userPrompt: (event.currentTarget as HTMLTextAreaElement).value,
                          }))
                        }
                      />
                    </label>

                    <div class="row-actions">
                      <button
                        class="secondary"
                        disabled={Boolean(compareRunIds[scenario.id]) || !eventBridgeReady}
                        onClick={() => {
                          if (!activeProfile) {
                            return;
                          }
                          void runCompareScenario(scenario, activeProfile);
                        }}
                      >
                        Run Scenario
                      </button>
                      <button
                        class="secondary"
                        disabled={!compareRunIds[scenario.id]}
                        onClick={() => void cancelRun(compareRunIds[scenario.id] ?? null)}
                      >
                        Cancel
                      </button>
                      <span class="meta">{result.status}</span>
                    </div>

                    {result.error && (
                      <article class="error-panel inline">
                        <strong>Scenario Error</strong>
                        <p class="error-text">{result.error}</p>
                        {result.detail && (
                          <details>
                            <summary>Details</summary>
                            <pre>{result.detail}</pre>
                          </details>
                        )}
                      </article>
                    )}

                    <textarea rows={8} readOnly value={result.output} />
                    {result.latencyMs !== undefined && (
                      <p class="meta">Latency: {result.latencyMs}ms</p>
                    )}
                  </article>
                );
              })}
            </div>

            <datalist id="compare-models">
              {activeModels.map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
          </section>
        )}

        {activeTab === "history" && (
          <section class="card">
            <div class="card-header">
              <h2>History</h2>
              <div class="row-actions">
                <select
                  value={historyModeFilter}
                  onChange={(event) =>
                    setHistoryModeFilter((event.currentTarget as HTMLSelectElement).value as RunMode | "all")
                  }
                >
                  <option value="all">All modes</option>
                  <option value="single">Single</option>
                  <option value="chat">Chat</option>
                  <option value="compare">Compare</option>
                </select>
                <select
                  value={historyProfileFilter}
                  onChange={(event) => setHistoryProfileFilter((event.currentTarget as HTMLSelectElement).value)}
                >
                  <option value="all">All profiles</option>
                  {appState.profiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </select>
                <input
                  placeholder="Search history"
                  value={historyQuery}
                  onInput={(event) => setHistoryQuery((event.currentTarget as HTMLInputElement).value)}
                />
                <button
                  class="danger"
                  onClick={() => {
                    setAppState((prev) => ({ ...prev, runHistory: [] }));
                    setToast("History cleared.");
                  }}
                >
                  Clear
                </button>
              </div>
            </div>

            <div class="history-list">
              {filteredHistory.map((entry) => (
                <article key={entry.id} class="history-item">
                  <header>
                    <strong>{entry.mode}</strong>
                    <span>{entry.model}</span>
                    <span>{entry.status}</span>
                    <span>{formatTime(entry.createdAt)}</span>
                    {entry.latencyMs !== undefined && <span>{entry.latencyMs}ms</span>}
                    {entry.usage?.totalTokens !== undefined && <span>{entry.usage.totalTokens} tok</span>}
                  </header>
                  <p class="snippet">System: {entry.systemPrompt || "(none)"}</p>
                  <p class="snippet">User: {entry.userPrompt}</p>
                  {entry.error?.message && (
                    <article class="error-panel inline">
                      <strong>Recorded Error</strong>
                      <p class="error-text">{entry.error.message}</p>
                      {entry.error.detail && (
                        <details>
                          <summary>Details</summary>
                          <pre>{entry.error.detail}</pre>
                        </details>
                      )}
                    </article>
                  )}
                  <textarea rows={6} readOnly value={entry.output} />
                </article>
              ))}
              {!filteredHistory.length && <p class="empty">No history entries for this filter.</p>}
            </div>
          </section>
        )}

        {activeTab === "settings" && (
          <section class="card">
            <div class="card-header">
              <h2>Settings</h2>
              <div class="row-actions">
                <button class="secondary" onClick={addProfile}>
                  New Profile
                </button>
                <button class="secondary" onClick={exportState}>
                  Export JSON
                </button>
                <label class="import-button">
                  Import JSON
                  <input
                    type="file"
                    accept="application/json"
                    onChange={(event) => {
                      const file = (event.currentTarget as HTMLInputElement).files?.[0];
                      if (!file) {
                        return;
                      }
                      void importState(file);
                      (event.currentTarget as HTMLInputElement).value = "";
                    }}
                  />
                </label>
              </div>
            </div>

            <div class="grid two">
              <label>
                <span>Edit Profile</span>
                <select
                  value={settingsProfileId}
                  onChange={(event) => setSettingsProfileId((event.currentTarget as HTMLSelectElement).value)}
                >
                  {appState.profiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <span>Compare Concurrency (1-10)</span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={appState.settings.compareConcurrency}
                  onInput={(event) =>
                    setAppState((prev) => ({
                      ...prev,
                      settings: {
                        ...prev.settings,
                        compareConcurrency: clamp(
                          Math.round(
                            toNumber(
                              (event.currentTarget as HTMLInputElement).value,
                              prev.settings.compareConcurrency
                            )
                          ),
                          1,
                          10
                        ),
                      },
                    }))
                  }
                />
              </label>
            </div>

            {appState.profiles
              .filter((profile) => profile.id === settingsProfileId)
              .map((profile) => {
                const headers = profile.customHeaders;
                const modelsUrl = profile.modelsUrlOverride || deriveModelsUrl(profile.endpointUrl);

                return (
                  <div class="settings-panel" key={profile.id}>
                    <div class="grid two">
                      <label>
                        <span>Profile Name</span>
                        <input
                          value={profile.name}
                          onInput={(event) =>
                            updateProfile(profile.id, (current) => ({
                              ...current,
                              name: (event.currentTarget as HTMLInputElement).value,
                            }))
                          }
                        />
                      </label>
                      <label>
                        <span>Active Profile</span>
                        <button
                          class="primary"
                          onClick={() =>
                            setAppState((prev) => ({
                              ...prev,
                              settings: {
                                ...prev.settings,
                                activeProfileId: profile.id,
                              },
                            }))
                          }
                        >
                          {appState.settings.activeProfileId === profile.id ? "Active" : "Set Active"}
                        </button>
                      </label>
                    </div>

                    <label>
                      <span>Endpoint URL (single full URL)</span>
                      <input
                        value={profile.endpointUrl}
                        onInput={(event) =>
                          updateProfile(profile.id, (current) => ({
                            ...current,
                            endpointUrl: (event.currentTarget as HTMLInputElement).value,
                          }))
                        }
                      />
                    </label>

                    <label>
                      <span>Models URL Override (optional)</span>
                      <input
                        value={profile.modelsUrlOverride ?? ""}
                        placeholder={deriveModelsUrl(profile.endpointUrl)}
                        onInput={(event) =>
                          updateProfile(profile.id, (current) => ({
                            ...current,
                            modelsUrlOverride: (event.currentTarget as HTMLInputElement).value,
                          }))
                        }
                      />
                    </label>

                    <label>
                      <span>Bearer Token (stored in system keychain)</span>
                      <input
                        type="password"
                        value={keychainTokenDrafts[profile.id] ?? ""}
                        onInput={(event) =>
                          setKeychainTokenDrafts((prev) => ({
                            ...prev,
                            [profile.id]: (event.currentTarget as HTMLInputElement).value,
                          }))
                        }
                      />
                    </label>

                    <div class="row-actions">
                      <button
                        class="secondary"
                        disabled={Boolean(keychainTokenLoading[profile.id] || keychainTokenSaving[profile.id])}
                        onClick={() => void loadKeychainToken(profile.id, { toast: true })}
                      >
                        Reload Token
                      </button>
                      <button
                        class="secondary"
                        disabled={Boolean(keychainTokenLoading[profile.id] || keychainTokenSaving[profile.id])}
                        onClick={() => void saveKeychainToken(profile.id)}
                      >
                        Save Token
                      </button>
                      <button
                        class="danger"
                        disabled={Boolean(keychainTokenLoading[profile.id] || keychainTokenSaving[profile.id])}
                        onClick={() => void clearKeychainToken(profile.id)}
                      >
                        Clear Token
                      </button>
                      <span class="meta">
                        {keychainTokenLoading[profile.id]
                          ? "Loading keychain token..."
                          : keychainTokenSaving[profile.id]
                            ? "Updating keychain token..."
                            : (keychainTokenDrafts[profile.id] ?? "") !== (keychainStoredTokens[profile.id] ?? "")
                              ? "Token changed. Save to apply."
                              : keychainStoredTokens[profile.id]
                                ? "Token loaded from keychain."
                                : "No token saved for this profile."}
                      </span>
                    </div>

                    <div class="row-actions">
                      <button class="secondary" onClick={() => void fetchModels(profile)}>
                        Fetch Models
                      </button>
                      <span class="meta">Models endpoint: {modelsUrl}</span>
                    </div>

                    <label>
                      <span>Default Model</span>
                      <input
                        list={`models-${profile.id}`}
                        value={profile.defaultModel ?? ""}
                        onInput={(event) =>
                          updateProfile(profile.id, (current) => ({
                            ...current,
                            defaultModel: (event.currentTarget as HTMLInputElement).value,
                          }))
                        }
                      />
                      <datalist id={`models-${profile.id}`}>
                        {(appState.modelCache[profile.id] ?? []).map((model) => (
                          <option key={model} value={model} />
                        ))}
                      </datalist>
                    </label>

                    <div class="grid five">
                      <label>
                        <span>Temp</span>
                        <input
                          type="number"
                          step="0.1"
                          value={profile.defaultParams.temperature}
                          onInput={(event) =>
                            updateProfile(profile.id, (current) => ({
                              ...current,
                              defaultParams: {
                                ...current.defaultParams,
                                temperature: clamp(
                                  toNumber(
                                    (event.currentTarget as HTMLInputElement).value,
                                    current.defaultParams.temperature
                                  ),
                                  0,
                                  2
                                ),
                              },
                            }))
                          }
                        />
                      </label>
                      <label>
                        <span>Max Tokens</span>
                        <input
                          type="number"
                          step="1"
                          value={profile.defaultParams.maxTokens}
                          onInput={(event) =>
                            updateProfile(profile.id, (current) => ({
                              ...current,
                              defaultParams: {
                                ...current.defaultParams,
                                maxTokens: clamp(
                                  toNumber(
                                    (event.currentTarget as HTMLInputElement).value,
                                    current.defaultParams.maxTokens
                                  ),
                                  1,
                                  16000
                                ),
                              },
                            }))
                          }
                        />
                      </label>
                      <label>
                        <span>Top P</span>
                        <input
                          type="number"
                          step="0.1"
                          value={profile.defaultParams.topP}
                          onInput={(event) =>
                            updateProfile(profile.id, (current) => ({
                              ...current,
                              defaultParams: {
                                ...current.defaultParams,
                                topP: clamp(
                                  toNumber(
                                    (event.currentTarget as HTMLInputElement).value,
                                    current.defaultParams.topP
                                  ),
                                  0,
                                  1
                                ),
                              },
                            }))
                          }
                        />
                      </label>
                      <label>
                        <span>Presence</span>
                        <input
                          type="number"
                          step="0.1"
                          value={profile.defaultParams.presencePenalty}
                          onInput={(event) =>
                            updateProfile(profile.id, (current) => ({
                              ...current,
                              defaultParams: {
                                ...current.defaultParams,
                                presencePenalty: clamp(
                                  toNumber(
                                    (event.currentTarget as HTMLInputElement).value,
                                    current.defaultParams.presencePenalty
                                  ),
                                  -2,
                                  2
                                ),
                              },
                            }))
                          }
                        />
                      </label>
                      <label>
                        <span>Frequency</span>
                        <input
                          type="number"
                          step="0.1"
                          value={profile.defaultParams.frequencyPenalty}
                          onInput={(event) =>
                            updateProfile(profile.id, (current) => ({
                              ...current,
                              defaultParams: {
                                ...current.defaultParams,
                                frequencyPenalty: clamp(
                                  toNumber(
                                    (event.currentTarget as HTMLInputElement).value,
                                    current.defaultParams.frequencyPenalty
                                  ),
                                  -2,
                                  2
                                ),
                              },
                            }))
                          }
                        />
                      </label>
                    </div>

                    <div class="card sub-card">
                      <div class="card-header compact">
                        <h3>Custom Headers</h3>
                        <button
                          class="secondary"
                          onClick={() =>
                            setProfileHeaders(profile.id, [
                              ...headers,
                              {
                                id: createId(),
                                key: "",
                                value: "",
                                enabled: true,
                              },
                            ])
                          }
                        >
                          Add Header
                        </button>
                      </div>
                      <p class="meta">
                        `authorization`, `proxy-authorization`, and cookie headers are blocked here. Use Bearer
                        Token above for auth.
                      </p>

                      {headers.map((header) => (
                        <div class="header-row" key={header.id}>
                          <input
                            placeholder="Header key"
                            value={header.key}
                            onInput={(event) =>
                              setProfileHeaders(
                                profile.id,
                                headers.map((current) =>
                                  current.id === header.id
                                    ? {
                                        ...current,
                                        key: (event.currentTarget as HTMLInputElement).value,
                                      }
                                    : current
                                )
                              )
                            }
                          />
                          <input
                            placeholder="Header value"
                            value={header.value}
                            onInput={(event) =>
                              setProfileHeaders(
                                profile.id,
                                headers.map((current) =>
                                  current.id === header.id
                                    ? {
                                        ...current,
                                        value: (event.currentTarget as HTMLInputElement).value,
                                      }
                                    : current
                                )
                              )
                            }
                          />
                          <label class="checkbox-wrap">
                            <input
                              type="checkbox"
                              checked={header.enabled}
                              onChange={(event) =>
                                setProfileHeaders(
                                  profile.id,
                                  headers.map((current) =>
                                    current.id === header.id
                                      ? {
                                          ...current,
                                          enabled: (event.currentTarget as HTMLInputElement).checked,
                                        }
                                      : current
                                  )
                                )
                              }
                            />
                            Enabled
                          </label>
                          <button
                            class="danger"
                            onClick={() =>
                              setProfileHeaders(
                                profile.id,
                                headers.filter((current) => current.id !== header.id)
                              )
                            }
                          >
                            Remove
                          </button>
                        </div>
                      ))}

                      {!headers.length && <p class="empty">No custom headers configured.</p>}
                    </div>

                    <div class="row-actions">
                      <button class="danger" onClick={() => removeProfile(profile.id)}>
                        Delete Profile
                      </button>
                    </div>
                  </div>
                );
              })}
          </section>
        )}
      </main>

      {toast && <div class="toast">{toast}</div>}
    </div>
  );
}

export default App;
