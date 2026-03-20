/**
 * ClaudeCodeAdapterLive - Scoped live implementation for the Claude Code provider adapter.
 *
 * Wraps `ClaudeCodeSessionManager` behind the `ClaudeCodeAdapter` service contract and
 * maps manager failures into the shared `ProviderAdapterError` algebra.
 *
 * @module ClaudeCodeAdapterLive
 */
import {
  type CanonicalItemType,
  type CanonicalRequestType,
  type ProviderEvent,
  type ProviderRuntimeEvent,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  ProviderItemId,
  ThreadId,
} from "@t3tools/contracts";
import { Effect, Layer, Queue, Stream } from "effect";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import { ClaudeCodeAdapter, type ClaudeCodeAdapterShape } from "../Services/ClaudeCodeAdapter.ts";
import { PiAiSessionManager } from "../../piAiSessionManager.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";

const PROVIDER = "claude-code" as const;

export interface ClaudeCodeAdapterLiveOptions {
  readonly manager?: PiAiSessionManager;
  readonly makeManager?: () => PiAiSessionManager;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
}

// ---------------------------------------------------------------------------
// Error mapping helpers
// ---------------------------------------------------------------------------

function toMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message;
  }
  return fallback;
}

function toSessionError(
  threadId: ThreadId,
  cause: unknown,
): ProviderAdapterSessionNotFoundError | ProviderAdapterSessionClosedError | undefined {
  const normalized = toMessage(cause, "").toLowerCase();
  if (normalized.includes("unknown session") || normalized.includes("unknown provider session")) {
    return new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  if (normalized.includes("session is closed")) {
    return new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  return undefined;
}

function toRequestError(threadId: ThreadId, method: string, cause: unknown): ProviderAdapterError {
  const sessionError = toSessionError(threadId, cause);
  if (sessionError) {
    return sessionError;
  }
  return new ProviderAdapterRequestError({
    provider: PROVIDER,
    method,
    detail: toMessage(cause, `${method} failed`),
    cause,
  });
}

// ---------------------------------------------------------------------------
// Payload helpers
// ---------------------------------------------------------------------------

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

// ---------------------------------------------------------------------------
// Event translation: ProviderEvent → ProviderRuntimeEvent[]
// ---------------------------------------------------------------------------

function toTurnStatus(value: unknown): "completed" | "failed" | "cancelled" | "interrupted" {
  switch (value) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return value;
    default:
      return "completed";
  }
}

/** Map a Claude Code tool name to the canonical item type. */
function toolNameToCanonicalItemType(toolName: string): CanonicalItemType {
  switch (toolName) {
    case "Bash":
      return "command_execution";
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return "file_change";
    case "Agent":
    case "Skill":
      return "collab_agent_tool_call";
    case "WebSearch":
    case "WebFetch":
      return "web_search";
    default:
      if (toolName.startsWith("mcp__") || toolName.startsWith("mcp_")) {
        return "mcp_tool_call";
      }
      return "dynamic_tool_call";
  }
}

function itemTitle(itemType: CanonicalItemType): string | undefined {
  switch (itemType) {
    case "assistant_message":
      return "Assistant message";
    case "user_message":
      return "User message";
    case "reasoning":
      return "Reasoning";
    case "plan":
      return "Plan";
    case "command_execution":
      return "Ran command";
    case "file_change":
      return "File change";
    case "mcp_tool_call":
      return "MCP tool call";
    case "dynamic_tool_call":
      return "Tool call";
    case "collab_agent_tool_call":
      return "Agent tool call";
    case "web_search":
      return "Web search";
    case "image_view":
      return "Image view";
    case "error":
      return "Error";
    default:
      return undefined;
  }
}

function asRuntimeItemId(itemId: ProviderItemId): RuntimeItemId {
  return RuntimeItemId.makeUnsafe(itemId);
}

function asRuntimeRequestId(requestId: string): RuntimeRequestId {
  return RuntimeRequestId.makeUnsafe(requestId);
}

function asRuntimeTaskId(taskId: string): RuntimeTaskId {
  return RuntimeTaskId.makeUnsafe(taskId);
}

function eventRawSource(event: ProviderEvent): NonNullable<ProviderRuntimeEvent["raw"]>["source"] {
  return event.kind === "request" ? "claude-code.sdk.message" : "claude-code.sdk.status";
}

function providerRefsFromEvent(
  event: ProviderEvent,
): ProviderRuntimeEvent["providerRefs"] | undefined {
  const refs: Record<string, string> = {};
  if (event.turnId) refs.providerTurnId = event.turnId;
  if (event.itemId) refs.providerItemId = event.itemId;
  if (event.requestId) refs.providerRequestId = event.requestId;

  return Object.keys(refs).length > 0 ? (refs as ProviderRuntimeEvent["providerRefs"]) : undefined;
}

function runtimeEventBase(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
): Omit<ProviderRuntimeEvent, "type" | "payload"> {
  const refs = providerRefsFromEvent(event);
  return {
    eventId: event.id,
    provider: event.provider,
    threadId: canonicalThreadId,
    createdAt: event.createdAt,
    ...(event.turnId ? { turnId: event.turnId } : {}),
    ...(event.itemId ? { itemId: asRuntimeItemId(event.itemId) } : {}),
    ...(event.requestId ? { requestId: asRuntimeRequestId(event.requestId) } : {}),
    ...(refs ? { providerRefs: refs } : {}),
    raw: {
      source: eventRawSource(event),
      method: event.method,
      payload: event.payload ?? {},
    },
  };
}

function toCanonicalRequestType(method: string): CanonicalRequestType {
  switch (method) {
    case "tool/requestApproval":
      return "command_execution_approval";
    default:
      return "unknown";
  }
}

/**
 * Maps a single `ProviderEvent` from the ClaudeCodeSessionManager into
 * zero or more canonical `ProviderRuntimeEvent`s.
 */
function mapProviderEventToRuntimeEvents(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
): ReadonlyArray<ProviderRuntimeEvent> {
  const payload = asObject(event.payload);
  const base = runtimeEventBase(event, canonicalThreadId);

  // ------------------------------------------------------------------
  // Error events
  // ------------------------------------------------------------------
  if (event.kind === "error") {
    if (!event.message) {
      return [];
    }
    return [
      {
        ...base,
        type: "runtime.error",
        payload: {
          message: event.message,
          class: "provider_error",
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Request events (approval requests from Claude Code)
  // ------------------------------------------------------------------
  if (event.kind === "request") {
    const detail =
      asString(payload?.command) ?? asString(payload?.reason) ?? asString(payload?.prompt);
    return [
      {
        ...base,
        type: "request.opened",
        payload: {
          requestType: toCanonicalRequestType(event.method),
          ...(detail ? { detail } : {}),
          ...(event.payload !== undefined ? { args: event.payload } : {}),
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Session lifecycle
  // ------------------------------------------------------------------
  if (event.method === "session.init") {
    return [
      {
        ...base,
        type: "session.started",
        payload: {
          ...(event.message ? { message: event.message } : {}),
          ...(event.payload !== undefined ? { resume: event.payload } : {}),
        },
      },
      {
        ...base,
        type: "session.state.changed",
        payload: {
          state: "ready",
          ...(event.message ? { reason: event.message } : {}),
        },
      },
    ];
  }

  if (event.method === "session.status") {
    const summary = asString(payload?.status) ?? asString(payload?.summary) ?? event.message;
    const toolProgressPayload: Record<string, unknown> = {};
    if (summary) {
      toolProgressPayload.summary = summary;
    }
    return [
      {
        ...base,
        type: "tool.progress",
        payload: toolProgressPayload,
      },
    ];
  }

  // ------------------------------------------------------------------
  // Assistant message
  // ------------------------------------------------------------------
  if (event.method === "assistant.message") {
    const events: ProviderRuntimeEvent[] = [];
    const message = asObject(payload?.message);
    const content = asArray(message?.content) ?? asArray(payload?.content) ?? [];

    // Emit item.started for the assistant message itself
    events.push({
      ...base,
      type: "item.started",
      payload: {
        itemType: "assistant_message" as CanonicalItemType,
        status: "inProgress",
        title: "Assistant message",
      },
    });

    // Process content blocks for tool_use entries
    for (const block of content) {
      const blockObj = asObject(block);
      if (!blockObj) continue;

      if (blockObj.type === "tool_use") {
        const toolName = asString(blockObj.name) ?? "unknown";
        const toolItemType = toolNameToCanonicalItemType(toolName);
        const toolId = asString(blockObj.id);
        events.push({
          ...base,
          ...(toolId ? { itemId: asRuntimeItemId(ProviderItemId.makeUnsafe(toolId)) } : {}),
          type: "item.started",
          payload: {
            itemType: toolItemType,
            status: "inProgress",
            ...(itemTitle(toolItemType) ? { title: itemTitle(toolItemType) } : {}),
            ...(toolName ? { detail: toolName } : {}),
            ...(block !== undefined ? { data: block } : {}),
          },
        });
      }
    }

    // Emit item.completed for the assistant message
    events.push({
      ...base,
      type: "item.completed",
      payload: {
        itemType: "assistant_message" as CanonicalItemType,
        status: "completed",
        title: "Assistant message",
      },
    });

    return events;
  }

  // ------------------------------------------------------------------
  // Streaming delta
  // ------------------------------------------------------------------
  if (event.method === "assistant.delta") {
    const delta =
      event.textDelta ??
      asString(payload?.textDelta) ??
      asString(payload?.delta) ??
      asString(payload?.text);
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...base,
        type: "content.delta",
        payload: {
          streamKind: "assistant_text",
          delta,
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Turn lifecycle
  // ------------------------------------------------------------------
  if (event.method === "turn/started") {
    const turnId = event.turnId;
    if (!turnId) {
      return [];
    }
    return [
      {
        ...base,
        turnId,
        type: "turn.started",
        payload: {},
      },
    ];
  }

  if (event.method === "turn.result") {
    const result = payload;
    const usage = asObject(result?.usage);
    const costUsd = asNumber(result?.costUsd) ?? asNumber(result?.totalCostUsd);
    return [
      {
        ...base,
        type: "turn.completed",
        payload: {
          state: toTurnStatus(result?.status ?? "completed"),
          ...(usage !== undefined ? { usage } : {}),
          ...(costUsd !== undefined ? { totalCostUsd: costUsd } : {}),
        },
      },
    ];
  }

  if (event.method === "turn.result.error") {
    const errorMessage = asString(payload?.message) ?? event.message ?? "Turn failed";
    const isAbort =
      asString(payload?.reason) === "aborted" || errorMessage.toLowerCase().includes("abort");
    if (isAbort) {
      return [
        {
          ...base,
          type: "turn.aborted",
          payload: {
            reason: errorMessage,
          },
        },
      ];
    }
    return [
      {
        ...base,
        type: "turn.completed",
        payload: {
          state: "failed",
          errorMessage,
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Tool progress / summary
  // ------------------------------------------------------------------
  if (event.method === "tool.progress") {
    return [
      {
        ...base,
        type: "tool.progress",
        payload: {
          ...(asString(payload?.toolUseId) ? { toolUseId: asString(payload?.toolUseId) } : {}),
          ...(asString(payload?.toolName) ? { toolName: asString(payload?.toolName) } : {}),
          ...(asString(payload?.summary) ? { summary: asString(payload?.summary) } : {}),
          ...(asNumber(payload?.elapsedSeconds) !== undefined
            ? { elapsedSeconds: asNumber(payload?.elapsedSeconds) }
            : {}),
        },
      },
    ];
  }

  if (event.method === "tool.summary") {
    const summary = asString(payload?.summary) ?? asString(payload?.text);
    if (!summary) {
      return [];
    }
    const precedingToolUseIds = asArray(payload?.precedingToolUseIds)
      ?.map((id) => asString(id))
      .filter((id): id is string => id !== undefined);
    return [
      {
        ...base,
        type: "tool.summary" as const,
        payload: {
          summary,
          ...(precedingToolUseIds && precedingToolUseIds.length > 0 ? { precedingToolUseIds } : {}),
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Task lifecycle
  // ------------------------------------------------------------------
  if (event.method === "task.started") {
    const taskId = asString(payload?.taskId) ?? asString(payload?.id);
    if (!taskId) {
      return [];
    }
    return [
      {
        ...base,
        type: "task.started",
        payload: {
          taskId: asRuntimeTaskId(taskId),
          ...(asString(payload?.taskType) ? { taskType: asString(payload?.taskType) } : {}),
        },
      },
    ];
  }

  if (event.method === "task.progress") {
    const taskId = asString(payload?.taskId) ?? asString(payload?.id);
    const description = asString(payload?.description) ?? asString(payload?.text);
    if (!taskId || !description) {
      return [];
    }
    return [
      {
        ...base,
        type: "task.progress",
        payload: {
          taskId: asRuntimeTaskId(taskId),
          description,
        },
      },
    ];
  }

  if (event.method === "task.completed") {
    const taskId = asString(payload?.taskId) ?? asString(payload?.id);
    if (!taskId) {
      return [];
    }
    return [
      {
        ...base,
        type: "task.completed",
        payload: {
          taskId: asRuntimeTaskId(taskId),
          status: "completed",
          ...(asString(payload?.summary) ? { summary: asString(payload?.summary) } : {}),
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Hook lifecycle
  // ------------------------------------------------------------------
  if (event.method === "hook.started") {
    const hookId = asString(payload?.hookId) ?? asString(payload?.hook_id) ?? "unknown";
    const hookName = asString(payload?.hookName) ?? asString(payload?.hook_name) ?? "unknown";
    const hookEvent = asString(payload?.hookEvent) ?? asString(payload?.hook_event) ?? "unknown";
    return [
      {
        ...base,
        type: "hook.started" as const,
        payload: {
          hookId,
          hookName,
          hookEvent,
        },
      },
    ];
  }

  if (event.method === "hook.progress") {
    const hookId = asString(payload?.hookId) ?? asString(payload?.hook_id) ?? "unknown";
    return [
      {
        ...base,
        type: "hook.progress",
        payload: {
          hookId,
          ...(asString(payload?.output) ? { output: asString(payload?.output) } : {}),
          ...(asString(payload?.stdout) ? { stdout: asString(payload?.stdout) } : {}),
          ...(asString(payload?.stderr) ? { stderr: asString(payload?.stderr) } : {}),
        },
      },
    ];
  }

  if (event.method === "hook.completed") {
    const hookId = asString(payload?.hookId) ?? asString(payload?.hook_id) ?? "unknown";
    const outcome = asString(payload?.outcome);
    const resolvedOutcome =
      outcome === "success" || outcome === "error" || outcome === "cancelled" ? outcome : "success";
    return [
      {
        ...base,
        type: "hook.completed",
        payload: {
          hookId,
          outcome: resolvedOutcome,
          ...(asString(payload?.output) ? { output: asString(payload?.output) } : {}),
          ...(asString(payload?.stdout) ? { stdout: asString(payload?.stdout) } : {}),
          ...(asString(payload?.stderr) ? { stderr: asString(payload?.stderr) } : {}),
          ...(typeof payload?.exitCode === "number"
            ? { exitCode: payload.exitCode as number }
            : {}),
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Auth status
  // ------------------------------------------------------------------
  if (event.method === "auth.status") {
    return [
      {
        ...base,
        type: "auth.status",
        payload: {
          ...(asBoolean(payload?.isAuthenticating) !== undefined
            ? { isAuthenticating: asBoolean(payload?.isAuthenticating) }
            : {}),
          ...(asArray(payload?.output) ? { output: asArray(payload?.output) as string[] } : {}),
          ...(asString(payload?.error) ? { error: asString(payload?.error) } : {}),
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Files persisted
  // ------------------------------------------------------------------
  if (event.method === "files.persisted") {
    const rawFiles = asArray(payload?.files) ?? [];
    const files = rawFiles
      .map((entry) => {
        const obj = asObject(entry);
        if (!obj) return undefined;
        const filename = asString(obj.filename);
        const fileId = asString(obj.fileId) ?? asString(obj.file_id);
        if (!filename || !fileId) return undefined;
        return { filename, fileId };
      })
      .filter((f): f is { filename: string; fileId: string } => f !== undefined);

    const rawFailed = asArray(payload?.failed);
    const failed = rawFailed
      ?.map((entry) => {
        const obj = asObject(entry);
        if (!obj) return undefined;
        const filename = asString(obj.filename);
        const error = asString(obj.error);
        if (!filename || !error) return undefined;
        return { filename, error };
      })
      .filter((f): f is { filename: string; error: string } => f !== undefined);

    return [
      {
        ...base,
        type: "files.persisted",
        payload: {
          files,
          ...(failed && failed.length > 0 ? { failed } : {}),
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Account rate limits
  // ------------------------------------------------------------------
  if (event.method === "account.rate-limits") {
    return [
      {
        ...base,
        type: "account.rate-limits.updated",
        payload: {
          rateLimits: event.payload ?? {},
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Session exit
  // ------------------------------------------------------------------
  if (event.method === "session/exited" || event.method === "session/closed") {
    return [
      {
        ...base,
        type: "session.exited",
        payload: {
          ...(event.message ? { reason: event.message } : {}),
          ...(event.method === "session/closed" ? { exitKind: "graceful" } : {}),
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Error method (notification-kind errors)
  // ------------------------------------------------------------------
  if (event.method === "error") {
    const message =
      asString(asObject(payload?.error)?.message) ?? event.message ?? "Provider runtime error";
    const willRetry = payload?.willRetry === true;
    return [
      {
        type: willRetry ? "runtime.warning" : "runtime.error",
        ...base,
        payload: {
          message,
          ...(!willRetry ? { class: "provider_error" as const } : {}),
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  // Unhandled event — ignored.
  return [];
}

// ---------------------------------------------------------------------------
// Adapter factory
// ---------------------------------------------------------------------------

const makeClaudeCodeAdapter = (options?: ClaudeCodeAdapterLiveOptions) =>
  Effect.gen(function* () {
    const nativeEventLogger =
      options?.nativeEventLogger ??
      (options?.nativeEventLogPath !== undefined
        ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
            stream: "native",
          })
        : undefined);

    const manager = yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (options?.manager) {
          return options.manager;
        }
        return options?.makeManager?.() ?? new PiAiSessionManager();
      }),
      (manager) =>
        Effect.sync(() => {
          try {
            manager.stopAll();
          } catch {
            // Finalizers should never fail and block shutdown.
          }
        }),
    );

    const startSession: ClaudeCodeAdapterShape["startSession"] = (input) => {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return Effect.fail(
          new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          }),
        );
      }

      return Effect.tryPromise({
        try: () => manager.startSession(input),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: input.threadId,
            detail: toMessage(cause, "Failed to start Claude Code adapter session."),
            cause,
          }),
      }).pipe(Effect.map((session) => session));
    };

    const sendTurn: ClaudeCodeAdapterShape["sendTurn"] = (input) =>
      Effect.tryPromise({
        try: () =>
          manager.sendTurn(input.threadId, input.input, input.model, input.interactionMode),
        catch: (cause) => toRequestError(input.threadId, "turn/start", cause),
      }).pipe(
        Effect.map((result) => ({
          ...result,
          threadId: input.threadId,
        })),
      );

    const interruptTurn: ClaudeCodeAdapterShape["interruptTurn"] = (threadId) =>
      Effect.sync(() => {
        manager.interruptTurn(threadId);
      });

    const respondToRequest: ClaudeCodeAdapterShape["respondToRequest"] = (
      threadId,
      requestId,
      decision,
    ) =>
      Effect.sync(() => {
        manager.respondToRequest(threadId, requestId, decision);
      });

    const respondToUserInput: ClaudeCodeAdapterShape["respondToUserInput"] = (
      _threadId,
      _requestId,
      _answers,
    ) =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "respondToUserInput",
          detail: "Claude Code does not support structured user-input requests.",
        }),
      );

    const stopSession: ClaudeCodeAdapterShape["stopSession"] = (threadId) =>
      Effect.sync(() => {
        manager.stopSession(threadId);
      });

    const listSessions: ClaudeCodeAdapterShape["listSessions"] = () =>
      Effect.sync(() => manager.listSessions());

    const hasSession: ClaudeCodeAdapterShape["hasSession"] = (threadId) =>
      Effect.sync(() => manager.hasSession(threadId));

    const readThread: ClaudeCodeAdapterShape["readThread"] = (threadId) =>
      Effect.succeed({
        threadId,
        turns: [],
      });

    const rollbackThread: ClaudeCodeAdapterShape["rollbackThread"] = (threadId, _numTurns) =>
      Effect.succeed({
        threadId,
        turns: [],
      });

    const stopAll: ClaudeCodeAdapterShape["stopAll"] = () =>
      Effect.sync(() => {
        manager.stopAll();
      });

    const runtimeEventQueue = yield* Queue.unbounded<ProviderRuntimeEvent>();

    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const writeNativeEvent = (event: ProviderEvent) =>
          Effect.gen(function* () {
            if (!nativeEventLogger) {
              return;
            }
            yield* nativeEventLogger.write(event, event.threadId);
          });

        const services = yield* Effect.services<never>();
        const listener = (event: ProviderEvent) =>
          Effect.gen(function* () {
            yield* writeNativeEvent(event);
            const runtimeEvents = mapProviderEventToRuntimeEvents(event, event.threadId);
            if (runtimeEvents.length === 0) {
              yield* Effect.logDebug("ignoring unhandled Claude Code provider event", {
                method: event.method,
                threadId: event.threadId,
                turnId: event.turnId,
                itemId: event.itemId,
              });
              return;
            }
            yield* Queue.offerAll(runtimeEventQueue, runtimeEvents);
          }).pipe(Effect.runPromiseWith(services));
        manager.on("event", listener);
        return listener;
      }),
      (listener) =>
        Effect.gen(function* () {
          yield* Effect.sync(() => {
            manager.off("event", listener);
          });
          yield* Queue.shutdown(runtimeEventQueue);
        }),
    );

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "restart-session",
      },
      startSession,
      sendTurn,
      interruptTurn,
      readThread,
      rollbackThread,
      respondToRequest,
      respondToUserInput,
      stopSession,
      listSessions,
      hasSession,
      stopAll,
      streamEvents: Stream.fromQueue(runtimeEventQueue),
    } satisfies ClaudeCodeAdapterShape;
  });

export const ClaudeCodeAdapterLive = Layer.effect(ClaudeCodeAdapter, makeClaudeCodeAdapter());

export function makeClaudeCodeAdapterLive(options?: ClaudeCodeAdapterLiveOptions) {
  return Layer.effect(ClaudeCodeAdapter, makeClaudeCodeAdapter(options));
}
