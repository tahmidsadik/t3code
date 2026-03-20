import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import {
  ApprovalRequestId,
  EventId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderSession,
  type ProviderSessionStartInput,
  type ProviderTurnStartResult,
  type RuntimeMode,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";

import {
  query,
  type Query,
  type SDKMessage,
  type SDKPartialAssistantMessage,
  type SDKResultMessage,
  type CanUseTool,
  type PermissionResult,
  type PermissionMode,
  type Options,
} from "@anthropic-ai/claude-agent-sdk";

// ---------------------------------------------------------------------------
// Deferred helper – bridges the async approval flow between the SDK's
// canUseTool callback and the UI's respondToRequest call.
// ---------------------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Session context
// ---------------------------------------------------------------------------

interface ClaudeCodeSessionContext {
  sessionId: string | null;
  query: Query | null;
  abortController: AbortController;
  pendingApprovals: Map<string, Deferred<PermissionResult>>;
  model: string;
  cwd: string;
  runtimeMode: RuntimeMode;
  threadId: ThreadId;
  stopping: boolean;
  activeTurnId: TurnId | null;
}

// ---------------------------------------------------------------------------
// RuntimeMode → SDK permission mode mapping
// ---------------------------------------------------------------------------

function toPermissionMode(runtimeMode: RuntimeMode): PermissionMode {
  return runtimeMode === "full-access" ? "bypassPermissions" : "default";
}

function shouldBypassPermissions(runtimeMode: RuntimeMode): boolean {
  return runtimeMode === "full-access";
}

// ---------------------------------------------------------------------------
// Event helpers
// ---------------------------------------------------------------------------

function makeProviderEvent(
  threadId: ThreadId,
  kind: "session" | "notification" | "request" | "error",
  method: string,
  extra?: Partial<ProviderEvent>,
): ProviderEvent {
  return {
    id: EventId.makeUnsafe(randomUUID()),
    kind,
    provider: "claude-code",
    threadId,
    createdAt: new Date().toISOString(),
    method,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Text delta extraction from streaming events
// ---------------------------------------------------------------------------

function extractTextDelta(msg: SDKPartialAssistantMessage): string | undefined {
  const event = (msg as { event?: { type?: string; delta?: { text?: string } } }).event;
  if (event?.type === "content_block_delta" && typeof event.delta?.text === "string") {
    return event.delta.text;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export interface ClaudeCodeSessionManagerEvents {
  event: [event: ProviderEvent];
}

export class ClaudeCodeSessionManager extends EventEmitter<ClaudeCodeSessionManagerEvents> {
  private readonly sessions = new Map<string, ClaudeCodeSessionContext>();

  // -----------------------------------------------------------------------
  // startSession
  // -----------------------------------------------------------------------

  async startSession(input: ProviderSessionStartInput): Promise<ProviderSession> {
    const threadId = input.threadId;
    const now = new Date().toISOString();
    const resolvedCwd = input.cwd ?? process.cwd();
    const model = input.model ?? "claude-sonnet-4-20250514";
    const runtimeMode: RuntimeMode = input.runtimeMode ?? "full-access";
    const apiKey = input.providerOptions?.["claude-code"]?.apiKey;
    const effort = input.modelOptions?.["claude-code"]?.effort;

    const abortController = new AbortController();

    const ctx: ClaudeCodeSessionContext = {
      sessionId: null,
      query: null,
      abortController,
      pendingApprovals: new Map(),
      model,
      cwd: resolvedCwd,
      runtimeMode,
      threadId,
      stopping: false,
      activeTurnId: null,
    };

    this.sessions.set(threadId, ctx);

    this.emitEvent(
      makeProviderEvent(threadId, "session", "session/connecting", {
        message: "Starting Claude Code session",
      }),
    );

    try {
      const canUseTool = this.makeCanUseTool(ctx);

      const options: Options = {
        cwd: resolvedCwd,
        model,
        permissionMode: toPermissionMode(runtimeMode),
        canUseTool,
        allowDangerouslySkipPermissions: shouldBypassPermissions(runtimeMode),
        includePartialMessages: true,
        persistSession: false,
        ...(input.resumeCursor ? { resume: input.resumeCursor as string } : {}),
        ...(effort ? { effort: effort as "low" | "medium" | "high" } : {}),
        env: {
          ...process.env,
          ...(apiKey ? { ANTHROPIC_API_KEY: apiKey } : {}),
        },
      };

      const q = query({ prompt: "", options });
      ctx.query = q;

      // Spawn the async consumer – don't await it; it runs for the session lifetime.
      this.consumeMessages(ctx, q).catch((err) => {
        if (!ctx.stopping) {
          this.emitEvent(
            makeProviderEvent(threadId, "error", "session/consumerError", {
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      });

      const session: ProviderSession = {
        provider: "claude-code",
        status: "ready",
        runtimeMode,
        model,
        cwd: resolvedCwd,
        threadId,
        createdAt: now,
        updatedAt: now,
      };

      this.emitEvent(
        makeProviderEvent(threadId, "session", "session/ready", {
          message: "Claude Code session ready",
        }),
      );

      return session;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to start Claude Code session.";
      this.emitEvent(makeProviderEvent(threadId, "error", "session/startFailed", { message }));
      this.sessions.delete(threadId);
      throw new Error(message, { cause: error });
    }
  }

  // -----------------------------------------------------------------------
  // sendTurn
  // -----------------------------------------------------------------------

  async sendTurn(
    threadId: ThreadId,
    input: string | undefined,
    model?: string,
    interactionMode?: "default" | "plan",
  ): Promise<ProviderTurnStartResult> {
    const ctx = this.requireSession(threadId);
    const turnId = TurnId.makeUnsafe(randomUUID());
    ctx.activeTurnId = turnId;

    const effectiveModel = model ?? ctx.model;
    const permissionMode = interactionMode === "plan" ? "plan" : toPermissionMode(ctx.runtimeMode);
    const canUseTool = this.makeCanUseTool(ctx);

    const options: Options = {
      ...(ctx.sessionId ? { resume: ctx.sessionId } : {}),
      cwd: ctx.cwd,
      model: effectiveModel,
      permissionMode: permissionMode as PermissionMode,
      canUseTool,
      includePartialMessages: true,
      persistSession: false,
    };

    const q = query({ prompt: input ?? "", options });
    ctx.query = q;

    // Spawn the async consumer for this turn.
    this.consumeMessages(ctx, q).catch((err) => {
      if (!ctx.stopping) {
        this.emitEvent(
          makeProviderEvent(threadId, "error", "turn/consumerError", {
            message: err instanceof Error ? err.message : String(err),
            turnId,
          }),
        );
      }
    });

    return {
      threadId,
      turnId,
      ...(ctx.sessionId ? { resumeCursor: ctx.sessionId } : {}),
    };
  }

  // -----------------------------------------------------------------------
  // interruptTurn
  // -----------------------------------------------------------------------

  interruptTurn(threadId: ThreadId): void {
    const ctx = this.sessions.get(threadId);
    if (!ctx?.query) {
      return;
    }
    ctx.query.interrupt();
  }

  // -----------------------------------------------------------------------
  // respondToRequest
  // -----------------------------------------------------------------------

  respondToRequest(
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ): void {
    const ctx = this.requireSession(threadId);
    const deferred = ctx.pendingApprovals.get(requestId);
    if (!deferred) {
      throw new Error(`Unknown pending approval request: ${requestId}`);
    }

    ctx.pendingApprovals.delete(requestId);

    if (decision === "decline" || decision === "cancel") {
      deferred.resolve({ behavior: "deny", message: "User declined" });
    } else {
      deferred.resolve({ behavior: "allow" });
    }

    this.emitEvent(
      makeProviderEvent(threadId, "notification", "tool/requestApproval/decision", {
        requestId,
        payload: { requestId, decision },
      }),
    );
  }

  // -----------------------------------------------------------------------
  // stopSession
  // -----------------------------------------------------------------------

  stopSession(threadId: ThreadId): void {
    const ctx = this.sessions.get(threadId);
    if (!ctx) {
      return;
    }

    ctx.stopping = true;
    ctx.abortController.abort();

    // Reject all pending approvals.
    for (const [, deferred] of ctx.pendingApprovals) {
      deferred.reject(new Error("Session stopped"));
    }
    ctx.pendingApprovals.clear();

    ctx.query = null;

    this.emitEvent(
      makeProviderEvent(threadId, "session", "session/closed", {
        message: "Session stopped",
      }),
    );

    this.sessions.delete(threadId);
  }

  // -----------------------------------------------------------------------
  // Utility accessors
  // -----------------------------------------------------------------------

  listSessions(): ProviderSession[] {
    const now = new Date().toISOString();
    return Array.from(this.sessions.values(), (ctx) => ({
      provider: "claude-code" as const,
      status: ctx.stopping ? ("closed" as const) : ("ready" as const),
      runtimeMode: ctx.runtimeMode,
      model: ctx.model,
      cwd: ctx.cwd,
      threadId: ctx.threadId,
      ...(ctx.activeTurnId ? { activeTurnId: ctx.activeTurnId } : {}),
      ...(ctx.sessionId ? { resumeCursor: ctx.sessionId } : {}),
      createdAt: now,
      updatedAt: now,
    }));
  }

  hasSession(threadId: ThreadId): boolean {
    return this.sessions.has(threadId);
  }

  stopAll(): void {
    for (const threadId of this.sessions.keys()) {
      this.stopSession(threadId as ThreadId);
    }
  }

  // -----------------------------------------------------------------------
  // Private: require session
  // -----------------------------------------------------------------------

  private requireSession(threadId: ThreadId): ClaudeCodeSessionContext {
    const ctx = this.sessions.get(threadId);
    if (!ctx) {
      throw new Error(`Unknown session for thread: ${threadId}`);
    }
    if (ctx.stopping) {
      throw new Error(`Session is closed for thread: ${threadId}`);
    }
    return ctx;
  }

  // -----------------------------------------------------------------------
  // Private: canUseTool factory
  // -----------------------------------------------------------------------

  private makeCanUseTool(ctx: ClaudeCodeSessionContext): CanUseTool {
    return async (toolName, toolInput, options) => {
      if (ctx.runtimeMode === "full-access") {
        return { behavior: "allow" };
      }

      const deferred = createDeferred<PermissionResult>();
      const requestId = ApprovalRequestId.makeUnsafe(randomUUID());
      ctx.pendingApprovals.set(requestId, deferred);

      this.emitEvent(
        makeProviderEvent(ctx.threadId, "request", "tool/requestApproval", {
          requestId,
          turnId: ctx.activeTurnId ?? undefined,
          payload: {
            toolName,
            toolInput,
            suggestions: options?.suggestions,
            blockedPath: options?.blockedPath,
            decisionReason: options?.decisionReason,
            toolUseID: options?.toolUseID,
          },
        }),
      );

      return deferred.promise;
    };
  }

  // -----------------------------------------------------------------------
  // Private: SDK message consumer
  // -----------------------------------------------------------------------

  private async consumeMessages(ctx: ClaudeCodeSessionContext, q: Query): Promise<void> {
    for await (const msg of q) {
      if (ctx.stopping) {
        break;
      }

      this.handleSDKMessage(ctx, msg);
    }
  }

  private handleSDKMessage(ctx: ClaudeCodeSessionContext, msg: SDKMessage): void {
    const threadId = ctx.threadId;

    switch (msg.type) {
      case "system": {
        const systemMsg = msg as { subtype?: string; session_id?: string };
        if (systemMsg.subtype === "init") {
          ctx.sessionId = systemMsg.session_id ?? null;
          this.emitEvent(makeProviderEvent(threadId, "session", "session.init", { payload: msg }));
        } else if (systemMsg.subtype === "status") {
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "session.status", { payload: msg }),
          );
        } else if (systemMsg.subtype === "files_persisted") {
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "files.persisted", { payload: msg }),
          );
        } else {
          this.emitEvent(
            makeProviderEvent(
              threadId,
              "notification",
              `system.${systemMsg.subtype ?? "unknown"}`,
              {
                payload: msg,
              },
            ),
          );
        }
        break;
      }

      case "assistant": {
        this.emitEvent(
          makeProviderEvent(threadId, "notification", "assistant.message", {
            turnId: ctx.activeTurnId ?? undefined,
            payload: msg,
          }),
        );
        break;
      }

      case "stream_event": {
        const textDelta = extractTextDelta(msg as SDKPartialAssistantMessage);
        this.emitEvent(
          makeProviderEvent(threadId, "notification", "assistant.delta", {
            turnId: ctx.activeTurnId ?? undefined,
            textDelta,
            payload: msg,
          }),
        );
        break;
      }

      case "result": {
        const resultMsg = msg as SDKResultMessage;
        if ((resultMsg as { subtype?: string }).subtype === "success") {
          ctx.activeTurnId = null;
          this.emitEvent(makeProviderEvent(threadId, "session", "turn.result", { payload: msg }));
        } else {
          const errorPayload = msg as { error?: { message?: string }; errors?: string[] };
          const message =
            errorPayload.error?.message ??
            (errorPayload.errors ? errorPayload.errors.join("; ") : "Turn completed with error");
          ctx.activeTurnId = null;
          this.emitEvent(
            makeProviderEvent(threadId, "error", "turn.result.error", {
              message,
              payload: msg,
            }),
          );
        }
        break;
      }

      case "tool_progress": {
        this.emitEvent(
          makeProviderEvent(threadId, "notification", "tool.progress", {
            turnId: ctx.activeTurnId ?? undefined,
            payload: msg,
          }),
        );
        break;
      }

      case "tool_use_summary": {
        this.emitEvent(
          makeProviderEvent(threadId, "notification", "tool.summary", {
            turnId: ctx.activeTurnId ?? undefined,
            payload: msg,
          }),
        );
        break;
      }

      case "auth_status": {
        this.emitEvent(
          makeProviderEvent(threadId, "notification", "auth.status", { payload: msg }),
        );
        break;
      }

      case "rate_limit_event": {
        this.emitEvent(
          makeProviderEvent(threadId, "notification", "account.rate-limits", { payload: msg }),
        );
        break;
      }

      default: {
        // Handle remaining message types by their type field.
        const anyMsg = msg as { type: string };
        if (anyMsg.type === "task_started") {
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "task.started", {
              turnId: ctx.activeTurnId ?? undefined,
              payload: msg,
            }),
          );
        } else if (anyMsg.type === "task_progress") {
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "task.progress", {
              turnId: ctx.activeTurnId ?? undefined,
              payload: msg,
            }),
          );
        } else if (anyMsg.type === "task_notification") {
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "task.completed", {
              turnId: ctx.activeTurnId ?? undefined,
              payload: msg,
            }),
          );
        } else if (anyMsg.type === "hook_started") {
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "hook.started", {
              turnId: ctx.activeTurnId ?? undefined,
              payload: msg,
            }),
          );
        } else if (anyMsg.type === "hook_progress") {
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "hook.progress", {
              turnId: ctx.activeTurnId ?? undefined,
              payload: msg,
            }),
          );
        } else if (anyMsg.type === "hook_response") {
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "hook.completed", {
              turnId: ctx.activeTurnId ?? undefined,
              payload: msg,
            }),
          );
        }
        break;
      }
    }
  }

  // -----------------------------------------------------------------------
  // Private: emit event on the EventEmitter
  // -----------------------------------------------------------------------

  private emitEvent(event: ProviderEvent): void {
    this.emit("event", event);
  }
}
