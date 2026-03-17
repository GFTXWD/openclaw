import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const callGatewayMock = vi.fn();
  const dispatchAcpCompletionMock = vi.fn();
  const loadRegistryMock = vi.fn();
  const saveRegistryMock = vi.fn();
  return {
    callGatewayMock,
    dispatchAcpCompletionMock,
    loadRegistryMock,
    saveRegistryMock,
  };
});

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => hoisted.callGatewayMock(opts),
}));

vi.mock("./acp-completion-dispatch.js", () => ({
  dispatchAcpCompletion: (payload: unknown) => hoisted.dispatchAcpCompletionMock(payload),
}));

vi.mock("./acp-completion-registry.store.js", () => ({
  loadAcpCompletionRegistryFromDisk: () => hoisted.loadRegistryMock(),
  saveAcpCompletionRegistryToDisk: (runs: unknown) => hoisted.saveRegistryMock(runs),
}));

const {
  listAcpCompletionRunsForTests,
  registerAcpCompletionRun,
  resetAcpCompletionRegistryForTests,
} = await import("./acp-completion-registry.js");

async function flushQueuedWork() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("acp-completion-registry", () => {
  beforeEach(() => {
    resetAcpCompletionRegistryForTests({ persist: false });
    hoisted.loadRegistryMock.mockReset().mockReturnValue(new Map());
    hoisted.saveRegistryMock.mockReset();
    hoisted.dispatchAcpCompletionMock.mockReset().mockResolvedValue({
      delivered: true,
      path: "direct",
    });
    hoisted.callGatewayMock.mockReset().mockImplementation(async (argsUnknown: unknown) => {
      const args = argsUnknown as { method?: string };
      if (args.method === "agent.wait") {
        return {
          status: "ok",
          startedAt: 100,
          endedAt: 200,
        };
      }
      return {};
    });
  });

  it("watches registered ACP runs and dispatches completion when the child run ends", async () => {
    registerAcpCompletionRun({
      runId: "run-1",
      childSessionKey: "agent:codex:acp:s1",
      childAgentId: "codex",
      parentSessionKey: "agent:main:main",
      taskLabel: "Finish callback bridge",
      spawnMode: "run",
    });

    await flushQueuedWork();

    expect(hoisted.callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "agent.wait",
        params: expect.objectContaining({
          runId: "run-1",
        }),
      }),
    );
    expect(hoisted.dispatchAcpCompletionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        record: expect.objectContaining({
          runId: "run-1",
          childSessionKey: "agent:codex:acp:s1",
          parentSessionKey: "agent:main:main",
        }),
        snapshot: expect.objectContaining({
          status: "ok",
          endedAt: 200,
        }),
      }),
    );
    const stored = listAcpCompletionRunsForTests().get("run-1");
    expect(stored?.completionDeliveredAt).toEqual(expect.any(Number));
  });
});
