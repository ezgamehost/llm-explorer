# AGENTS.md

This file defines repo-specific instructions for coding agents working in `llm-explorer`.

## Mission

Build and maintain a desktop prompt lab for OpenAI-compatible Cloudflare AI Gateway usage with:

- streaming responses
- secure-by-default endpoint/auth handling
- configurable profile/model/prompt UI
- stable local persistence for non-secret data

## Non-Negotiable Rules

1. Do not persist bearer tokens to disk; keep them in system keychain only.
2. Do not allow `authorization`/cookie-like custom headers in persisted profile headers.
3. Keep CSP enabled in `src-tauri/tauri.conf.json`.
4. Do not re-enable broad capabilities/plugins unless explicitly requested.
5. Preserve `Cancel All` behavior in compare mode (must stop queued work, not only active runs).

## Core Contracts

### Tauri commands (Rust)

- `fetch_models`
- `set_bearer_token`
- `get_bearer_token`
- `clear_bearer_token`
- `start_stream_run`
- `cancel_stream_run`

### Tauri event names

- `llm://run-started`
- `llm://run-delta`
- `llm://run-completed`
- `llm://run-error`
- `llm://run-cancelled`

If you change command/event payloads, update both frontend and backend in the same patch.

## Required Validation Before Handoff

Run all of the following and report results:

1. `pnpm lint`
2. `pnpm test`
3. `pnpm check:rust`
4. `cargo test --manifest-path src-tauri/Cargo.toml`

## Change Guidance

### Frontend (`src/`)

- Keep state shape centralized in `src/types.ts` and `src/state.ts`.
- Keep import/export normalization defensive against malformed JSON.
- Keep local storage bounded (history/output truncation, graceful save failures).

### Backend (`src-tauri/`)

- Validate endpoints (`https`, localhost `http` exception only).
- Enforce timeouts/cancellation during network send + stream read.
- Treat malformed SSE payloads as errors, not successful completions.
- Truncate upstream error bodies before sending to renderer.

## Testing Expectations for New Features

At minimum, add tests for:

1. state normalization/persistence edge cases (frontend)
2. endpoint/header validation (backend)
3. stream parsing/cancellation behavior (backend)

## Out of Scope Defaults

Unless requested, do not:

- add cloud telemetry/analytics
- add remote script loading
- widen Tauri permissions
- store encrypted secrets in custom app files
