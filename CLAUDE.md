# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

T3 Code is a minimal web GUI for coding agents. Currently Codex-first, with Claude Code support coming soon. It ships as both a web app (`npx t3`) and an Electron desktop app.

## Common Commands

```bash
# Install dependencies
bun install

# Development (hot reload for contracts + server + web)
bun run dev

# Desktop development
bun run dev:desktop

# Build everything (contracts → server → web via Turbo)
bun run build

# Production
bun run start

# Quality gates (all three must pass before considering work done)
bun run fmt          # Format with oxfmt
bun run fmt:check    # Check formatting without writing
bun run lint         # Lint with oxlint
bun run typecheck    # TypeScript strict checks across all packages

# Tests — NEVER run `bun test`. Always use `bun run test` (runs Vitest via Turbo).
bun run test

# Run a single test file
cd apps/server && bunx vitest run src/path/to/file.test.ts
# Or with a name filter
cd apps/server && bunx vitest run -t "test name pattern"
```

## Tooling

- **Runtime**: Node 24.13.1, Bun 1.3.9 (managed via `.mise.toml`)
- **Package manager**: Bun workspaces
- **Build orchestration**: Turborepo (`turbo.json`)
- **Formatter**: oxfmt (`.oxfmtrc.json`) — not Prettier
- **Linter**: oxlint (`.oxlintrc.json`) — not ESLint
- **Test runner**: Vitest 4. Server tests have 15s timeout.
- **Type system**: Effect/Schema for contracts and runtime; Zod is not used

## Workspace Layout

| Package              | Name                 | Role                                                                                                                                                     |
| -------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server`        | `t3`                 | Node.js WebSocket server. Wraps `codex app-server` (JSON-RPC over stdio), serves the React web app, manages provider sessions. Published to npm as `t3`. |
| `apps/web`           | `@t3tools/web`       | React + Vite + Tailwind v4 UI. Session UX, conversation/event rendering, client-side state via Zustand. Connects to server via WebSocket.                |
| `apps/desktop`       | `@t3tools/desktop`   | Electron shell. Spawns a desktop-scoped `t3` backend and loads the shared web app.                                                                       |
| `packages/contracts` | `@t3tools/contracts` | Shared Effect/Schema schemas and TypeScript contracts. **Schema-only — no runtime logic.**                                                               |
| `packages/shared`    | `@t3tools/shared`    | Shared runtime utilities. Uses explicit subpath exports (`@t3tools/shared/git`, `@t3tools/shared/DrainableWorker`) — **no barrel index**.                |

## Architecture

```
Browser (React + Vite)  ──ws://localhost:3773──▶  apps/server (Node.js)  ──JSON-RPC stdio──▶  codex app-server
```

### Server-side flow

1. **WebSocket server** (`wsServer.ts`) accepts connections, decodes typed requests using contracts from `packages/contracts/src/ws.ts`, routes to services.
2. **ProviderService** starts/resumes sessions with `codex app-server` over JSON-RPC on stdio.
3. **ProviderRuntimeIngestion** consumes provider runtime streams, normalizes into orchestration commands.
4. **OrchestrationEngine** persists events via event-sourcing (decider → projector pattern), updates read model.
5. **ServerPushBus** delivers ordered typed pushes to the browser on channels: `server.welcome`, `server.configUpdated`, `terminal.event`, `orchestration.domainEvent`.
6. **CheckpointReactor** captures git checkpoints per turn for diff/restore. **RuntimeReceiptBus** emits async milestone signals (e.g. `turn.processing.quiesced`).

All async workers use `DrainableWorker` for ordered processing and deterministic test synchronization via `drain()`.

### Client-side flow

- `WsTransport` manages connection state machine: `connecting → open → reconnecting → closed → disposed`. Queues outbound requests while disconnected.
- Push events are schema-validated at the transport boundary. Decode failures produce structured `WsDecodeDiagnostic`.

## Key Domain Concepts

- **Project**: top-level workspace with a `workspaceRoot` and threads
- **Thread**: durable conversation unit holding messages, activities, checkpoints
- **Turn**: one user→assistant work cycle; ends when follow-up work (including checkpointing) settles
- **Checkpoint**: hidden git ref capturing workspace state at a turn boundary, used for diffs and restore
- **Receipt**: lightweight signal for async milestone completion; tests wait on these instead of polling
- **Quiesced**: all follow-up work for a turn has settled

## Development Notes

- Dev commands default `T3CODE_STATE_DIR` to `~/.t3/dev` to isolate dev state from production.
- Run multiple dev instances: `T3CODE_DEV_INSTANCE=feature-xyz bun run dev:desktop` (shifts ports deterministically).
- Default ports: server `3773`, web `5733`.
- CI runs `lint`, `typecheck`, and `test` on PRs and pushes to `main`.
- Contracts must build first (`turbo.json` dependency: `@t3tools/contracts#build`).

## Code Conventions

- Long-term maintainability is a core priority. Extract shared logic into reusable modules; avoid duplicating logic across files.
- Performance and reliability first. Choose correctness and robustness over short-term convenience.
- `packages/contracts` is schema-only — never add runtime logic there.
- `packages/shared` uses explicit subpath exports — never add a barrel `index.ts`.
- The project uses Effect (effect-smol branch) heavily for server-side services and the contracts layer.
