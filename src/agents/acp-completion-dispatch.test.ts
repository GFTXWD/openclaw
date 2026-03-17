import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { AcpCompletionDispatchPayload } from "./acp-completion-registry.types.js";

function createDefaultConfig(): OpenClawConfig {
  return {
    session: {
      mainKey: "main",
    },
  };
}

const hoisted = vi.hoisted(() => {
  const callGatewayMock = vi.fn();
  const loadSessionStoreMock = vi.fn();
  const resolveStorePathMock = vi.fn();
  const resolveQueueSettingsMock = vi.fn();
  const isEmbeddedPiRunActiveMock = vi.fn();
  const queueEmbeddedPiMessageMock = vi.fn();
  const state = {
    cfg: createDefaultConfig(),
  };
  return {
    callGatewayMock,
    loadSessionStoreMock,
    resolveStorePathMock,
    resolveQueueSettingsMock,
    isEmbeddedPiRunActiveMock,
    queueEmbeddedPiMessageMock,
    state,
  };
});

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => hoisted.state.cfg,
  };
});

vi.mock("../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...actual,
    loadSessionStore: (storePath: string) => hoisted.loadSessionStoreMock(storePath),
    resolveStorePath: (store: unknown, opts: unknown) => hoisted.resolveStorePathMock(store, opts),
  };
});

vi.mock("../auto-reply/reply/queue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auto-reply/reply/queue.js")>();
  return {
    ...actual,
    resolveQueueSettings: (params: unknown) => hoisted.resolveQueueSettingsMock(params),
  };
});

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => hoisted.callGatewayMock(opts),
}));

vi.mock("./pi-embedded.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pi-embedded.js")>();
  return {
    ...actual,
    isEmbeddedPiRunActive: (sessionId: string) => hoisted.isEmbeddedPiRunActiveMock(sessionId),
    queueEmbeddedPiMessage: (sessionId: string, message: string) =>
      hoisted.queueEmbeddedPiMessageMock(sessionId, message),
  };
});

const { dispatchAcpCompletion } = await import("./acp-completion-dispatch.js");

function createPayload(): AcpCompletionDispatchPayload {
  return {
    record: {
      runId: "run-1",
      childSessionKey: "agent:codex:acp:s1",
      childAgentId: "codex",
      parentSessionKey: "agent:main:main",
      taskLabel: "Implement callback bridge",
      spawnMode: "run",
      registeredAt: Date.now(),
      deliveryDedupKey: "acp:v1:agent:codex:acp:s1:run-1",
    },
    snapshot: {
      status: "ok",
      endedAt: Date.now(),
    },
  };
}

describe("dispatchAcpCompletion", () => {
  beforeEach(() => {
    hoisted.state.cfg = createDefaultConfig();
    hoisted.resolveStorePathMock.mockReset().mockReturnValue("/tmp/sessions.json");
    hoisted.loadSessionStoreMock.mockReset().mockReturnValue({
      "agent:main:main": {
        sessionId: "sess-parent",
        updatedAt: Date.now(),
        channel: "discord",
      },
    });
    hoisted.resolveQueueSettingsMock.mockReset().mockReturnValue({
      mode: "followup",
      debounceMs: 0,
    });
    hoisted.isEmbeddedPiRunActiveMock.mockReset().mockReturnValue(false);
    hoisted.queueEmbeddedPiMessageMock.mockReset().mockReturnValue(false);
    hoisted.callGatewayMock.mockReset().mockImplementation(async (argsUnknown: unknown) => {
      const args = argsUnknown as { method?: string; params?: Record<string, unknown> };
      if (args.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "child finished successfully" }],
            },
          ],
        };
      }
      if (args.method === "agent") {
        return { runId: "parent-run-1" };
      }
      return {};
    });
  });

  it("injects ACP completion back into the parent session directly when idle", async () => {
    const result = await dispatchAcpCompletion(createPayload());

    expect(result.delivered).toBe(true);
    expect(result.path).toBe("direct");
    expect(result.event).toMatchObject({
      source: "acp",
      childRunId: "run-1",
      workerAgentId: "codex",
      dedupeKey: "acp:v1:agent:codex:acp:s1:run-1",
    });
    const agentCall = hoisted.callGatewayMock.mock.calls
      .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
      .find((request) => request.method === "agent");
    expect(agentCall?.params).toMatchObject({
      sessionKey: "agent:main:main",
      deliver: false,
      message: "Handle the attached ACP completion event and continue orchestration.",
    });
    expect(agentCall?.params?.internalEvents).toMatchObject([
      expect.objectContaining({
        source: "acp",
        childSessionKey: "agent:codex:acp:s1",
      }),
    ]);
  });

  it("steers ACP completion into the active parent run when queue mode allows it", async () => {
    hoisted.resolveQueueSettingsMock.mockReturnValue({
      mode: "steer",
      debounceMs: 0,
    });
    hoisted.isEmbeddedPiRunActiveMock.mockReturnValue(true);
    hoisted.queueEmbeddedPiMessageMock.mockReturnValue(true);

    const result = await dispatchAcpCompletion(createPayload());

    expect(result.delivered).toBe(true);
    expect(result.path).toBe("steered");
    expect(hoisted.queueEmbeddedPiMessageMock).toHaveBeenCalledWith(
      "sess-parent",
      expect.stringContaining("OpenClaw runtime context (internal):"),
    );
    const agentCall = hoisted.callGatewayMock.mock.calls
      .map((call: unknown[]) => call[0] as { method?: string })
      .find((request) => request.method === "agent");
    expect(agentCall).toBeUndefined();
  });
});
