import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_HISTORY_ITEMS,
  MAX_HISTORY_OUTPUT_CHARS,
  normalizeImportedState,
  loadAppState,
  saveAppState,
} from "./state";

const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

afterEach(() => {
  if (originalLocalStorageDescriptor) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorageDescriptor);
  } else {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  }
});

describe("normalizeImportedState", () => {
  it("drops malformed modelCache entries", () => {
    const state = normalizeImportedState({
      schemaVersion: 1,
      profiles: [],
      modelCache: {
        good: ["a", "b"],
        mixed: ["x", 2, null],
        bad: "not-array",
      },
    });

    expect(state.modelCache.good).toEqual(["a", "b"]);
    expect(state.modelCache.mixed).toEqual(["x"]);
    expect(state.modelCache.bad).toBeUndefined();
  });

  it("removes sensitive custom headers from imported profiles", () => {
    const state = normalizeImportedState({
      schemaVersion: 1,
      profiles: [
        {
          id: "p1",
          name: "P1",
          endpointUrl: "https://example.com/v1/chat/completions",
          customHeaders: [
            { id: "1", key: "x-foo", value: "bar", enabled: true },
            { id: "2", key: "Authorization", value: "Bearer secret", enabled: true },
            { id: "3", key: "  set-cookie  ", value: "x=y", enabled: true },
            { id: "4", key: "Proxy-Authorization", value: "abc", enabled: true },
            { id: "5", key: "cookie", value: "a=b", enabled: true },
          ],
          defaultParams: {
            temperature: 0.7,
            maxTokens: 100,
            topP: 1,
            presencePenalty: 0,
            frequencyPenalty: 0,
            stream: true,
          },
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    expect(state.profiles[0].customHeaders).toHaveLength(1);
    expect(state.profiles[0].customHeaders[0].key).toBe("x-foo");
  });

  it("clamps compare concurrency to safe bounds", () => {
    const low = normalizeImportedState({ settings: { compareConcurrency: -5 } });
    const high = normalizeImportedState({ settings: { compareConcurrency: 99 } });

    expect(low.settings.compareConcurrency).toBe(1);
    expect(high.settings.compareConcurrency).toBe(10);
  });

  it("falls back to first profile when activeProfileId is missing or invalid", () => {
    const state = normalizeImportedState({
      profiles: [
        {
          id: "p1",
          name: "P1",
          endpointUrl: "https://example.com/v1/chat/completions",
          defaultParams: {},
        },
        {
          id: "p2",
          name: "P2",
          endpointUrl: "https://example.org/v1/chat/completions",
          defaultParams: {},
        },
      ],
      settings: {
        activeProfileId: "missing",
      },
    });

    expect(state.settings.activeProfileId).toBe("p1");
  });

  it("clamps imported profile generation params to UI-safe limits", () => {
    const state = normalizeImportedState({
      profiles: [
        {
          id: "p1",
          name: "P1",
          endpointUrl: "https://example.com/v1/chat/completions",
          defaultParams: {
            temperature: 99,
            maxTokens: -5,
            topP: -2,
            presencePenalty: -9,
            frequencyPenalty: 9,
          },
        },
      ],
    });

    const params = state.profiles[0].defaultParams;
    expect(params.temperature).toBe(2);
    expect(params.maxTokens).toBe(1);
    expect(params.topP).toBe(0);
    expect(params.presencePenalty).toBe(-2);
    expect(params.frequencyPenalty).toBe(2);
  });

  it("caps imported history size and truncates oversized outputs", () => {
    const hugeOutput = "x".repeat(MAX_HISTORY_OUTPUT_CHARS + 250);
    const runHistory = Array.from({ length: MAX_HISTORY_ITEMS + 25 }, (_, idx) => ({
      id: `h-${idx}`,
      mode: "single",
      profileId: "p1",
      model: "m1",
      systemPrompt: "s",
      userPrompt: "u",
      output: hugeOutput,
      status: "completed",
      createdAt: "2026-01-01T00:00:00.000Z",
    }));

    const state = normalizeImportedState({
      profiles: [
        {
          id: "p1",
          name: "P1",
          endpointUrl: "https://example.com/v1/chat/completions",
          defaultParams: {},
        },
      ],
      runHistory,
    });

    expect(state.runHistory).toHaveLength(MAX_HISTORY_ITEMS);
    expect(state.runHistory[0].output.includes("[output truncated for local storage safety]")).toBe(true);
  });

  it("returns a safe fallback state when local storage contains malformed JSON", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (_key: string) => "{not json",
        setItem: (_key: string, _value: string) => undefined,
      } satisfies Pick<Storage, "getItem" | "setItem">,
    });

    const state = loadAppState();
    expect(state.schemaVersion).toBe(1);
    expect(state.profiles.length).toBeGreaterThan(0);
  });

  it("surfaces save failures when local storage throws", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (_key: string) => null,
        setItem: (_key: string, _value: string) => {
          throw new Error("quota exceeded");
        },
      } satisfies Pick<Storage, "getItem" | "setItem">,
    });

    const state = normalizeImportedState({});
    const result = saveAppState(state);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("quota exceeded");
  });
});
