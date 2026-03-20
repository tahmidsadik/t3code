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
  ProviderItemId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";

import { getModel } from "@mariozechner/pi-ai";
import { Agent, type AgentEvent } from "@mariozechner/pi-agent-core";
import { createCodingTools, createReadOnlyTools } from "@mariozechner/pi-coding-agent";

// ---------------------------------------------------------------------------
// Session context
// ---------------------------------------------------------------------------

interface PiAiSessionContext {
  agent: Agent;
  model: string;
  cwd: string;
  runtimeMode: RuntimeMode;
  threadId: ThreadId;
  stopping: boolean;
  activeTurnId: TurnId | null;
  apiKey: string | undefined;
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
// Model resolution
// ---------------------------------------------------------------------------

function resolveModel(modelSlug: string) {
  try {
    return getModel("anthropic", modelSlug as any);
  } catch {
    const variants = [modelSlug, modelSlug.replace(/-/g, "")];
    for (const variant of variants) {
      try {
        return getModel("anthropic", variant as any);
      } catch {
        // continue
      }
    }
    return {
      id: modelSlug,
      name: modelSlug,
      api: "anthropic-messages" as const,
      provider: "anthropic" as const,
      baseUrl: "https://api.anthropic.com" as const,
      reasoning: true,
      input: ["text" as const, "image" as const],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200000,
      maxTokens: 64000,
    };
  }
}

// ---------------------------------------------------------------------------
// API key resolution
// ---------------------------------------------------------------------------

function resolveApiKey(
  providerOptions?: ProviderSessionStartInput["providerOptions"],
): string | undefined {
  return (
    providerOptions?.["claude-code"]?.apiKey ??
    process.env.ANTHROPIC_API_KEY ??
    process.env.ANTHROPIC_OAUTH_TOKEN
  );
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export interface PiAiSessionManagerEvents {
  event: [event: ProviderEvent];
}

export class PiAiSessionManager extends EventEmitter<PiAiSessionManagerEvents> {
  private readonly sessions = new Map<string, PiAiSessionContext>();

  // -----------------------------------------------------------------------
  // startSession
  // -----------------------------------------------------------------------

  async startSession(input: ProviderSessionStartInput): Promise<ProviderSession> {
    const threadId = input.threadId;
    const now = new Date().toISOString();
    const resolvedCwd = input.cwd ?? process.cwd();
    const model = input.model ?? "claude-sonnet-4-6";
    const runtimeMode: RuntimeMode = input.runtimeMode ?? "full-access";
    const apiKey = resolveApiKey(input.providerOptions);

    const resolvedModel = resolveModel(model);
    const tools =
      runtimeMode === "full-access"
        ? createCodingTools(resolvedCwd)
        : createReadOnlyTools(resolvedCwd);

    const agent = new Agent({
      initialState: {
        systemPrompt: [
          "You are a helpful coding assistant.",
          `The user's working directory is: ${resolvedCwd}`,
          "You have access to tools for reading, writing, and editing files, and running bash commands.",
          "Use tools to help the user with their coding tasks.",
        ].join("\n"),
        model: resolvedModel,
        thinkingLevel: "medium",
        tools,
        messages: [],
      },
      getApiKey: async () => apiKey,
    });

    const ctx: PiAiSessionContext = {
      agent,
      model,
      cwd: resolvedCwd,
      runtimeMode,
      threadId,
      stopping: false,
      activeTurnId: null,
      apiKey,
    };

    this.sessions.set(threadId, ctx);

    this.emitEvent(
      makeProviderEvent(threadId, "session", "session/connecting", {
        message: "Starting Claude Code session (pi-ai)",
      }),
    );

    this.emitEvent(
      makeProviderEvent(threadId, "session", "session.init", {
        payload: { type: "system", subtype: "init" },
      }),
    );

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
  }

  // -----------------------------------------------------------------------
  // sendTurn
  // -----------------------------------------------------------------------

  async sendTurn(
    threadId: ThreadId,
    input: string | undefined,
    model?: string,
    _interactionMode?: "default" | "plan",
  ): Promise<ProviderTurnStartResult> {
    const ctx = this.requireSession(threadId);
    const turnId = TurnId.makeUnsafe(randomUUID());
    ctx.activeTurnId = turnId;

    // Update model if changed
    if (model && model !== ctx.model) {
      ctx.model = model;
      const resolvedModel = resolveModel(model);
      ctx.agent.setModel(resolvedModel);
    }

    // Notify listeners that the turn has started so the orchestration pipeline
    // can transition the session status to "running".
    this.emitEvent(
      makeProviderEvent(threadId, "session", "turn/started", {
        turnId,
        message: "Turn started",
      }),
    );

    // Subscribe to agent events and map them to provider events
    const unsubscribe = ctx.agent.subscribe((event: AgentEvent) => {
      if (ctx.stopping) return;
      this.mapAgentEvent(ctx, turnId, event);
    });

    // Run the agent loop asynchronously
    const runAgent = async () => {
      try {
        await ctx.agent.prompt(input ?? "");
        await ctx.agent.waitForIdle();
      } catch (err) {
        if (!ctx.stopping) {
          this.emitEvent(
            makeProviderEvent(threadId, "error", "turn.result.error", {
              turnId,
              message: err instanceof Error ? err.message : String(err),
              payload: {
                type: "result",
                subtype: "error",
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          );
        }
      } finally {
        unsubscribe();
        if (!ctx.stopping) {
          ctx.activeTurnId = null;
        }
      }
    };

    runAgent().catch((err) => {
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
    };
  }

  // -----------------------------------------------------------------------
  // interruptTurn
  // -----------------------------------------------------------------------

  interruptTurn(threadId: ThreadId): void {
    const ctx = this.sessions.get(threadId);
    if (!ctx) {
      return;
    }
    ctx.agent.abort();
  }

  // -----------------------------------------------------------------------
  // respondToRequest — no-op (tool approvals handled internally by agent)
  // -----------------------------------------------------------------------

  respondToRequest(
    _threadId: ThreadId,
    _requestId: ApprovalRequestId,
    _decision: ProviderApprovalDecision,
  ): void {
    // No-op: tool execution is handled by the agent loop directly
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
    ctx.agent.abort();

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

  private requireSession(threadId: ThreadId): PiAiSessionContext {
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
  // Private: map AgentEvent → ProviderEvent(s)
  // -----------------------------------------------------------------------

  private mapAgentEvent(ctx: PiAiSessionContext, turnId: TurnId, event: AgentEvent): void {
    const threadId = ctx.threadId;

    switch (event.type) {
      case "message_update": {
        if (event.assistantMessageEvent.type === "text_delta") {
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "assistant.delta", {
              turnId,
              textDelta: event.assistantMessageEvent.delta,
              payload: event.assistantMessageEvent,
            }),
          );
        }
        break;
      }

      case "message_end": {
        const msg = event.message;
        if (msg.role === "assistant") {
          const assistantMsg = msg as {
            role: "assistant";
            content: Array<{ type: string; text?: string }>;
            usage?: {
              input: number;
              output: number;
              cacheRead: number;
              cacheWrite: number;
              totalTokens: number;
              cost?: { total: number };
            };
            stopReason?: string;
            errorMessage?: string;
          };

          const textContent = assistantMsg.content
            .filter((c) => c.type === "text" && c.text)
            .map((c) => ({ type: "text" as const, text: c.text! }));

          // Emit assistant.message
          this.emitEvent(
            makeProviderEvent(threadId, "notification", "assistant.message", {
              turnId,
              payload: {
                type: "assistant",
                message: {
                  content: textContent.length > 0 ? textContent : [{ type: "text", text: "" }],
                },
              },
            }),
          );

          // If the stop reason indicates completion (not tool use), emit turn.result
          if (assistantMsg.stopReason !== "toolUse") {
            const usage = assistantMsg.usage;
            this.emitEvent(
              makeProviderEvent(threadId, "session", "turn.result", {
                turnId,
                payload: {
                  type: "result",
                  subtype: "success",
                  status: "completed",
                  usage: usage
                    ? {
                        inputTokens: usage.input,
                        outputTokens: usage.output,
                        cacheReadTokens: usage.cacheRead,
                        cacheWriteTokens: usage.cacheWrite,
                        totalTokens: usage.totalTokens,
                      }
                    : undefined,
                  costUsd: usage?.cost?.total,
                },
              }),
            );
          }

          // If it's an error, emit turn.result.error
          if (assistantMsg.errorMessage) {
            const isAbort = assistantMsg.stopReason === "aborted";
            this.emitEvent(
              makeProviderEvent(threadId, "error", "turn.result.error", {
                turnId,
                message: assistantMsg.errorMessage,
                payload: {
                  type: "result",
                  subtype: "error",
                  ...(isAbort ? { reason: "aborted" } : {}),
                  message: assistantMsg.errorMessage,
                },
              }),
            );
          }
        }
        break;
      }

      case "tool_execution_start": {
        const itemId = ProviderItemId.makeUnsafe(event.toolCallId);
        this.emitEvent(
          makeProviderEvent(threadId, "notification", "tool.progress", {
            turnId,
            itemId,
            payload: {
              toolName: event.toolName,
              args: event.args,
              status: "started",
            },
          }),
        );
        break;
      }

      case "tool_execution_end": {
        const itemId = ProviderItemId.makeUnsafe(event.toolCallId);
        this.emitEvent(
          makeProviderEvent(threadId, "notification", "tool.summary", {
            turnId,
            itemId,
            payload: {
              toolName: event.toolName,
              result: event.result,
              isError: event.isError,
              status: "completed",
            },
          }),
        );
        break;
      }

      case "agent_end": {
        // If we haven't already emitted turn.result (e.g., multi-turn tool loop),
        // emit it now. Check if the agent ended successfully.
        if (ctx.activeTurnId === turnId) {
          // Find the last assistant message to get final usage
          const messages = ctx.agent.state.messages;
          const lastAssistant = [...messages].toReversed().find((m) => m.role === "assistant") as
            | {
                role: "assistant";
                usage?: {
                  input: number;
                  output: number;
                  cacheRead: number;
                  cacheWrite: number;
                  totalTokens: number;
                  cost?: { total: number };
                };
                stopReason?: string;
              }
            | undefined;

          if (!lastAssistant || lastAssistant.stopReason !== "toolUse") {
            // Already handled in message_end
            return;
          }

          // Final turn.result for multi-step tool execution
          const usage = lastAssistant.usage;
          this.emitEvent(
            makeProviderEvent(threadId, "session", "turn.result", {
              turnId,
              payload: {
                type: "result",
                subtype: "success",
                status: "completed",
                usage: usage
                  ? {
                      inputTokens: usage.input,
                      outputTokens: usage.output,
                      cacheReadTokens: usage.cacheRead,
                      cacheWriteTokens: usage.cacheWrite,
                      totalTokens: usage.totalTokens,
                    }
                  : undefined,
                costUsd: usage?.cost?.total,
              },
            }),
          );
        }
        break;
      }

      // Other events (turn_start, turn_end, message_start, agent_start,
      // tool_execution_update) don't need provider event mapping
      default:
        break;
    }
  }

  // -----------------------------------------------------------------------
  // Private: emit event on the EventEmitter
  // -----------------------------------------------------------------------

  private emitEvent(event: ProviderEvent): void {
    this.emit("event", event);
  }
}
