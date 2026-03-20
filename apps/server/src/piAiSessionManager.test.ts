import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { ThreadId } from "@t3tools/contracts";
import type { ProviderEvent, ProviderSessionStartInput } from "@t3tools/contracts";

// ---------------------------------------------------------------------------
// Mock pi-ai and pi-agent-core before importing the manager
// ---------------------------------------------------------------------------

const mockPrompt = vi.fn();
const mockAbort = vi.fn();
const mockWaitForIdle = vi.fn().mockResolvedValue(undefined);
const mockSetModel = vi.fn();
const mockSubscribe = vi.fn();

vi.mock("@mariozechner/pi-ai", () => ({
  getModel: (_provider: string, modelId: string) => ({
    id: modelId,
    name: modelId,
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200000,
    maxTokens: 64000,
  }),
}));

vi.mock("@mariozechner/pi-agent-core", () => {
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class
  class MockAgent {
    prompt = mockPrompt;
    abort = mockAbort;
    waitForIdle = mockWaitForIdle;
    setModel = mockSetModel;
    subscribe = mockSubscribe;
    state = {
      messages: [] as unknown[],
      systemPrompt: "",
      model: null,
      thinkingLevel: "medium",
      tools: [],
      isStreaming: false,
      streamMessage: null,
      pendingToolCalls: new Set(),
    };
  }
  return { Agent: MockAgent };
});

vi.mock("@mariozechner/pi-coding-agent", () => ({
  createCodingTools: () => [
    { name: "read", label: "Read", description: "Read files" },
    { name: "bash", label: "Bash", description: "Run commands" },
  ],
  createReadOnlyTools: () => [{ name: "read", label: "Read", description: "Read files" }],
}));

import { PiAiSessionManager } from "./piAiSessionManager.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeThreadId(id = "test-thread"): ThreadId {
  return ThreadId.makeUnsafe(id);
}

function makeStartInput(overrides?: Partial<ProviderSessionStartInput>): ProviderSessionStartInput {
  return {
    threadId: makeThreadId(),
    runtimeMode: "full-access",
    ...overrides,
  };
}

/** Collect events emitted by the manager. */
function collectEvents(manager: PiAiSessionManager): ProviderEvent[] {
  const events: ProviderEvent[] = [];
  manager.on("event", (e) => events.push(e));
  return events;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("PiAiSessionManager", () => {
  let manager: PiAiSessionManager;

  beforeEach(() => {
    manager = new PiAiSessionManager();
    mockPrompt.mockReset().mockResolvedValue(undefined);
    mockAbort.mockReset();
    mockWaitForIdle.mockReset().mockResolvedValue(undefined);
    mockSetModel.mockReset();
    mockSubscribe.mockReset().mockReturnValue(() => {});
  });

  afterEach(() => {
    manager.stopAll();
  });

  // -------------------------------------------------------------------------
  // startSession
  // -------------------------------------------------------------------------

  describe("startSession", () => {
    it("emits session/connecting, session.init, and session/ready events", async () => {
      const events = collectEvents(manager);
      await manager.startSession(makeStartInput());

      const methods = events.map((e) => e.method);
      expect(methods).toContain("session/connecting");
      expect(methods).toContain("session.init");
      expect(methods).toContain("session/ready");
    });

    it("returns a ProviderSession with correct fields", async () => {
      const session = await manager.startSession(
        makeStartInput({ model: "claude-opus-4-6", cwd: "/tmp/test" }),
      );

      expect(session.provider).toBe("claude-code");
      expect(session.status).toBe("ready");
      expect(session.model).toBe("claude-opus-4-6");
      expect(session.cwd).toBe("/tmp/test");
      expect(session.runtimeMode).toBe("full-access");
    });

    it("registers the session in hasSession/listSessions", async () => {
      const threadId = makeThreadId("s1");
      await manager.startSession(makeStartInput({ threadId }));

      expect(manager.hasSession(threadId)).toBe(true);
      expect(manager.listSessions()).toHaveLength(1);
      expect(manager.listSessions()[0]!.threadId).toBe(threadId);
    });

    it("defaults model to claude-sonnet-4-6 when not specified", async () => {
      const session = await manager.startSession(makeStartInput());
      expect(session.model).toBe("claude-sonnet-4-6");
    });
  });

  // -------------------------------------------------------------------------
  // sendTurn
  // -------------------------------------------------------------------------

  describe("sendTurn", () => {
    it("calls agent.prompt with the user input", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      const result = await manager.sendTurn(threadId, "Say hello");
      expect(result.threadId).toBe(threadId);
      expect(result.turnId).toBeDefined();

      await vi.waitFor(() => {
        expect(mockPrompt).toHaveBeenCalledWith("Say hello");
      });
    });

    it("emits turn/started event", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));
      const events = collectEvents(manager);

      await manager.sendTurn(threadId, "test");

      const turnStarted = events.find((e) => e.method === "turn/started");
      expect(turnStarted).toBeDefined();
      expect(turnStarted!.kind).toBe("session");
    });

    it("subscribes to agent events during the turn", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      await manager.sendTurn(threadId, "test");

      expect(mockSubscribe).toHaveBeenCalled();
    });

    it("emits turn.result.error on agent error", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      mockPrompt.mockRejectedValue(new Error("API rate limited"));

      const events = collectEvents(manager);
      await manager.sendTurn(threadId, "test");

      await vi.waitFor(() => {
        const methods = events.map((e) => e.method);
        expect(methods).toContain("turn.result.error");
      });

      const errEvent = events.find((e) => e.method === "turn.result.error");
      expect(errEvent!.message).toBe("API rate limited");
    });

    it("throws when called on an unknown session", async () => {
      await expect(manager.sendTurn(makeThreadId("nonexistent"), "hello")).rejects.toThrow(
        "Unknown session",
      );
    });

    it("updates agent model when a different model is specified", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      await manager.sendTurn(threadId, "test", "claude-opus-4-6");

      expect(mockSetModel).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // interruptTurn
  // -------------------------------------------------------------------------

  describe("interruptTurn", () => {
    it("calls agent.abort()", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      manager.interruptTurn(threadId);

      expect(mockAbort).toHaveBeenCalled();
    });

    it("does not throw for an unknown session", () => {
      expect(() => manager.interruptTurn(makeThreadId("nonexistent"))).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // stopSession
  // -------------------------------------------------------------------------

  describe("stopSession", () => {
    it("removes session and emits session/closed", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      const events = collectEvents(manager);
      manager.stopSession(threadId);

      expect(manager.hasSession(threadId)).toBe(false);
      const closedEvent = events.find((e) => e.method === "session/closed");
      expect(closedEvent).toBeDefined();
    });

    it("aborts the agent on stop", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      manager.stopSession(threadId);
      expect(mockAbort).toHaveBeenCalled();
    });

    it("is idempotent for unknown sessions", () => {
      expect(() => manager.stopSession(makeThreadId("nonexistent"))).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // stopAll
  // -------------------------------------------------------------------------

  describe("stopAll", () => {
    it("stops all active sessions", async () => {
      const t1 = makeThreadId("t1");
      const t2 = makeThreadId("t2");
      await manager.startSession(makeStartInput({ threadId: t1 }));
      await manager.startSession(makeStartInput({ threadId: t2 }));

      manager.stopAll();

      expect(manager.hasSession(t1)).toBe(false);
      expect(manager.hasSession(t2)).toBe(false);
      expect(manager.listSessions()).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // listSessions / hasSession
  // -------------------------------------------------------------------------

  describe("listSessions / hasSession", () => {
    it("returns empty when no sessions exist", () => {
      expect(manager.listSessions()).toHaveLength(0);
      expect(manager.hasSession(makeThreadId())).toBe(false);
    });

    it("includes activeTurnId when a turn is in progress", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      // Hold the prompt so the turn stays active
      mockPrompt.mockReturnValue(new Promise(() => {}));
      mockWaitForIdle.mockReturnValue(new Promise(() => {}));

      await manager.sendTurn(threadId, "test");

      const sessions = manager.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.activeTurnId).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // Agent event mapping
  // -------------------------------------------------------------------------

  describe("agent event mapping", () => {
    it("maps message_update text_delta to assistant.delta provider events", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      // Capture the subscribe callback
      let eventCallback: ((e: unknown) => void) | undefined;
      mockSubscribe.mockImplementation((cb: (e: unknown) => void) => {
        eventCallback = cb;
        return () => {};
      });

      const events = collectEvents(manager);
      await manager.sendTurn(threadId, "test");

      // Simulate agent emitting a text delta
      eventCallback!({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Hello" },
        message: { role: "assistant", content: [{ type: "text", text: "Hello" }] },
      });

      const deltas = events.filter((e) => e.method === "assistant.delta");
      expect(deltas).toHaveLength(1);
      expect(deltas[0]!.textDelta).toBe("Hello");
    });

    it("maps tool_execution_start to tool.progress provider events", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      let eventCallback: ((e: unknown) => void) | undefined;
      mockSubscribe.mockImplementation((cb: (e: unknown) => void) => {
        eventCallback = cb;
        return () => {};
      });

      const events = collectEvents(manager);
      await manager.sendTurn(threadId, "test");

      eventCallback!({
        type: "tool_execution_start",
        toolCallId: "tool-1",
        toolName: "bash",
        args: { command: "ls" },
      });

      const toolEvents = events.filter((e) => e.method === "tool.progress");
      expect(toolEvents).toHaveLength(1);
      expect(toolEvents[0]!.itemId).toBe("tool-1");
    });

    it("maps tool_execution_end to tool.summary provider events", async () => {
      const threadId = makeThreadId();
      await manager.startSession(makeStartInput({ threadId }));

      let eventCallback: ((e: unknown) => void) | undefined;
      mockSubscribe.mockImplementation((cb: (e: unknown) => void) => {
        eventCallback = cb;
        return () => {};
      });

      const events = collectEvents(manager);
      await manager.sendTurn(threadId, "test");

      eventCallback!({
        type: "tool_execution_end",
        toolCallId: "tool-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "file.txt" }] },
        isError: false,
      });

      const toolEvents = events.filter((e) => e.method === "tool.summary");
      expect(toolEvents).toHaveLength(1);
      expect(toolEvents[0]!.itemId).toBe("tool-1");
    });
  });
});
