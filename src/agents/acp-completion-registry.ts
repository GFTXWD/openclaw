import { callGateway } from "../gateway/call.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.js";
import { dispatchAcpCompletion } from "./acp-completion-dispatch.js";
import {
  loadAcpCompletionRegistryFromDisk,
  saveAcpCompletionRegistryToDisk,
} from "./acp-completion-registry.store.js";
import {
  buildAcpCompletionDedupKey,
  type AcpCompletionRunRecord,
  type AcpCompletionSpawnMode,
  type AcpCompletionStatus,
  type AcpCompletionWaitSnapshot,
} from "./acp-completion-registry.types.js";

const log = createSubsystemLogger("agents/acp-completion-registry");

const WAIT_TIMEOUT_CHUNK_MS = 30 * 60_000;
const MIN_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 8_000;
const MAX_DELIVERY_RETRY_COUNT = 3;

const acpCompletionRuns = new Map<string, AcpCompletionRunRecord>();
const activeWatchers = new Set<string>();
const retryTimers = new Map<string, NodeJS.Timeout>();
let restoreAttempted = false;

function persistAcpCompletionRuns() {
  try {
    saveAcpCompletionRegistryToDisk(acpCompletionRuns);
  } catch {
    // ignore persistence failures
  }
}

function clearRetryTimer(runId: string) {
  const existing = retryTimers.get(runId);
  if (!existing) {
    return;
  }
  clearTimeout(existing);
  retryTimers.delete(runId);
}

function resolveRetryDelayMs(retryCount: number) {
  const boundedRetryCount = Math.max(0, Math.min(retryCount, 10));
  const backoffExponent = Math.max(0, boundedRetryCount - 1);
  const baseDelay = MIN_RETRY_DELAY_MS * 2 ** backoffExponent;
  return Math.min(baseDelay, MAX_RETRY_DELAY_MS);
}

function normalizeWaitSnapshot(snapshot: {
  status?: unknown;
  startedAt?: unknown;
  endedAt?: unknown;
  error?: unknown;
}): AcpCompletionWaitSnapshot | null {
  const statusRaw = typeof snapshot.status === "string" ? snapshot.status.trim().toLowerCase() : "";
  const status: AcpCompletionStatus =
    statusRaw === "ok" || statusRaw === "timeout" || statusRaw === "error" ? statusRaw : "unknown";
  if (!statusRaw) {
    return null;
  }
  return {
    status,
    startedAt: typeof snapshot.startedAt === "number" ? snapshot.startedAt : undefined,
    endedAt: typeof snapshot.endedAt === "number" ? snapshot.endedAt : undefined,
    error: typeof snapshot.error === "string" ? snapshot.error : undefined,
  };
}

async function waitForAcpRunTerminal(runId: string): Promise<AcpCompletionWaitSnapshot | null> {
  const wait = await callGateway<{
    status?: string;
    startedAt?: number;
    endedAt?: number;
    error?: string;
  }>({
    method: "agent.wait",
    params: {
      runId,
      timeoutMs: WAIT_TIMEOUT_CHUNK_MS,
    },
    timeoutMs: WAIT_TIMEOUT_CHUNK_MS + 2_000,
  });
  return normalizeWaitSnapshot(wait ?? {});
}

async function attemptDispatch(runId: string, snapshot: AcpCompletionWaitSnapshot) {
  const current = acpCompletionRuns.get(runId);
  if (!current || current.completionDeliveredAt) {
    return;
  }
  current.status = snapshot.status;
  current.error = snapshot.error;
  current.terminalObservedAt = current.terminalObservedAt ?? snapshot.endedAt ?? Date.now();
  current.receiptRef = current.receiptRef ?? `${current.childSessionKey}:${current.runId}`;
  persistAcpCompletionRuns();
  const delivery = await dispatchAcpCompletion({
    record: current,
    snapshot,
  });
  if (delivery.delivered) {
    clearRetryTimer(runId);
    current.completionDeliveredAt = Date.now();
    current.lastDeliveryError = undefined;
    persistAcpCompletionRuns();
    return;
  }
  current.deliveryAttemptCount = (current.deliveryAttemptCount ?? 0) + 1;
  current.lastDeliveryError = delivery.error;
  persistAcpCompletionRuns();
  if ((current.deliveryAttemptCount ?? 0) > MAX_DELIVERY_RETRY_COUNT) {
    log.warn(
      `ACP completion callback give up run=${runId} child=${current.childSessionKey} parent=${current.parentSessionKey} attempts=${current.deliveryAttemptCount ?? 0} error=${delivery.error ?? "unknown"}`,
    );
    return;
  }
  const retryDelayMs = resolveRetryDelayMs(current.deliveryAttemptCount ?? 0);
  clearRetryTimer(runId);
  const timer = setTimeout(() => {
    retryTimers.delete(runId);
    void attemptDispatch(runId, snapshot);
  }, retryDelayMs);
  timer.unref?.();
  retryTimers.set(runId, timer);
}

function watchRun(runId: string) {
  if (activeWatchers.has(runId)) {
    return;
  }
  activeWatchers.add(runId);
  void (async () => {
    try {
      for (;;) {
        const current = acpCompletionRuns.get(runId);
        if (!current || current.completionDeliveredAt || current.terminalObservedAt) {
          return;
        }
        const snapshot = await waitForAcpRunTerminal(runId);
        const latest = acpCompletionRuns.get(runId);
        if (!latest || latest.completionDeliveredAt) {
          return;
        }
        if (!snapshot) {
          continue;
        }
        await attemptDispatch(runId, snapshot);
        return;
      }
    } catch (error) {
      log.warn(`ACP completion watcher failed for ${runId}: ${String(error)}`);
    } finally {
      activeWatchers.delete(runId);
      const current = acpCompletionRuns.get(runId);
      if (current && !current.completionDeliveredAt && !current.terminalObservedAt) {
        watchRun(runId);
      }
    }
  })();
}

function armRun(runId: string) {
  const current = acpCompletionRuns.get(runId);
  if (!current || current.completionDeliveredAt) {
    return;
  }
  if (current.terminalObservedAt && current.status) {
    void attemptDispatch(runId, {
      status: current.status,
      endedAt: current.terminalObservedAt,
      error: current.error,
    });
    return;
  }
  watchRun(runId);
}

function ensureRestored() {
  if (restoreAttempted) {
    return;
  }
  restoreAttempted = true;
  try {
    for (const [runId, entry] of loadAcpCompletionRegistryFromDisk().entries()) {
      acpCompletionRuns.set(runId, entry);
    }
  } catch {
    // ignore restore failures
  }
  for (const runId of acpCompletionRuns.keys()) {
    armRun(runId);
  }
}

export function initAcpCompletionRegistry() {
  ensureRestored();
}

export function registerAcpCompletionRun(params: {
  runId: string;
  childSessionKey: string;
  childSessionId?: string;
  childAgentId: string;
  parentSessionKey: string;
  requesterOrigin?: Parameters<typeof normalizeDeliveryContext>[0];
  taskLabel?: string;
  spawnMode: AcpCompletionSpawnMode;
}) {
  ensureRestored();
  const runId = params.runId.trim();
  if (!runId) {
    return;
  }
  const existing = acpCompletionRuns.get(runId);
  const record: AcpCompletionRunRecord = {
    ...(existing ?? {}),
    runId,
    childSessionKey: params.childSessionKey.trim(),
    childSessionId: params.childSessionId?.trim() || existing?.childSessionId,
    childAgentId: params.childAgentId.trim(),
    parentSessionKey: params.parentSessionKey.trim(),
    requesterOrigin: normalizeDeliveryContext(params.requesterOrigin) ?? existing?.requesterOrigin,
    taskLabel: params.taskLabel?.trim() || existing?.taskLabel,
    spawnMode: params.spawnMode,
    registeredAt: existing?.registeredAt ?? Date.now(),
    deliveryDedupKey:
      existing?.deliveryDedupKey ??
      buildAcpCompletionDedupKey({
        childSessionKey: params.childSessionKey.trim(),
        childRunId: runId,
      }),
  };
  acpCompletionRuns.set(runId, record);
  persistAcpCompletionRuns();
  armRun(runId);
}

export function removeAcpCompletionRun(runId: string) {
  ensureRestored();
  const normalizedRunId = runId.trim();
  if (!normalizedRunId) {
    return;
  }
  clearRetryTimer(normalizedRunId);
  acpCompletionRuns.delete(normalizedRunId);
  persistAcpCompletionRuns();
}

export function listAcpCompletionRunsForTests() {
  ensureRestored();
  return new Map(acpCompletionRuns);
}

export function resetAcpCompletionRegistryForTests(params?: { persist?: boolean }) {
  for (const timer of retryTimers.values()) {
    clearTimeout(timer);
  }
  retryTimers.clear();
  activeWatchers.clear();
  acpCompletionRuns.clear();
  restoreAttempted = false;
  if (params?.persist !== false) {
    persistAcpCompletionRuns();
  }
}

initAcpCompletionRegistry();
