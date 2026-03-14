# LLM Explorer

Native Tauri desktop app for testing prompts against Cloudflare AI Gateway using OpenAI-compatible endpoints.

## What It Does

- Single-run prompt execution with streaming output
- Chat sessions with persisted local history
- Compare mode for running multiple scenarios in parallel
- Fully configurable endpoint, model, system/user prompts, and generation parameters
- Profile-based settings with model discovery via `/models`
- JSON export/import for local non-secret app data

## Tech Stack

- Frontend: Preact + TypeScript + Vite
- Desktop shell: Tauri 2
- Backend transport: Rust + reqwest stream handling

## Quick Start

### Prerequisites

- Node.js 20+
- pnpm (project is pinned via `packageManager`)
- Rust toolchain (stable)

### Install

```bash
pnpm install
```

### Run

```bash
pnpm tauri dev
```

## Scripts

- `pnpm dev` - Vite frontend dev server
- `pnpm tauri dev` - desktop app in development
- `pnpm build` - typecheck + production frontend build
- `pnpm lint` - TypeScript static checks
- `pnpm test` - Vitest unit tests
- `pnpm check:rust` - Rust compile check

## Security Model

- Bearer token is stored in the system keychain per profile and never written to app JSON/local storage.
- Sensitive custom headers are blocked (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`).
- Endpoint validation only allows `https`, with `http` permitted only for localhost.
- Upstream error bodies are truncated before renderer exposure.
- Tauri CSP is enabled in `src-tauri/tauri.conf.json`.

## Data Persistence

Persisted locally:

- profiles (without bearer token)
- prompt presets
- compare scenarios
- chat sessions
- run history (bounded/truncated for storage safety)

Not persisted:

- bearer tokens (managed by system keychain instead)

## Project Layout

- Frontend: `src/`
- Backend/Tauri: `src-tauri/`
- Static assets: `public/`
- CI: `.github/workflows/ci.yml`
- Agent instructions: `AGENTS.md`
- Path map: `CODEPATHS`

## Validation

Required verification:

```bash
pnpm lint
pnpm test
pnpm check:rust
cargo test --manifest-path src-tauri/Cargo.toml
```
