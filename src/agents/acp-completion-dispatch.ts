import { resolveQueueSettings } from "../auto-reply/reply/queue.js";
import { loadConfig } from "../config/config.js";
import {
  loadSessionStore,
  resolveAgentIdFromSessionKey,
  resolveMainSessionKey,
  resolveStorePath,
} from "../config/sessions.js";
import { callGateway } from "../gateway/call.js";
import { normalizeMainKey } from "../routing/session-key.js";
import type {
  AcpCompletionDispatchPayload,
  AcpCompletionDispatchResult,
  AcpCompletionStatus,
} from "./acp-completion-registry.types.js";
import { buildAnnounceIdempotencyKey } from "./announce-idempotency.js";
import {
  formatAgentInternalEventsForPrompt,
  type AgentTaskCompletionInternalEvent,
} from "./internal-events.js";
import { isEmbeddedPiRunActive, queueEmbeddedPiMessage } from "./pi-embedded.js";
import { runSubagentAnnounceDispatch } from "./subagent-announce-dispatch.js";
import { type AnnounceQueueItem, enqueueAnnounce } from "./subagent-announce-queue.js";
import { extractAssistantText, stripToolMessages } from "./tools/sessions-helpers.js";

const ACP_COMPLETION_TIMEOUT_MS = 90_000;
const ACP_COMPLETION_RESULT_MAX_BYTES = 64 * 1024;
const ACP_COMPLETION_SOURCE_TOOL = "acp_completion_callback";
const ACP_COMPLETION_DEFAULT_MESSAGE =
  "Handle the attached ACP completion event and continue orchestration.";

function capResultText(resultText: string): string {
  const trimmed = resultText.trim();
  if (!trimmed) {
    return "";
  }
  const totalBytes = Buffer.byteLength(trimmed, "utf8");
  if (totalBytes <= ACP_COMPLETION_RESULT_MAX_BYTES) {
    return trimmed;
  }
  const notice = `\n\n[truncated: ACP completion output exceeded ${Math.round(ACP_COMPLETION_RESULT_MAX_BYTES / 1024)}KB (${Math.round(totalBytes / 1024)}KB)]`;
  const maxPayloadBytes = Math.max(
    0,
    ACP_COMPLETION_RESULT_MAX_BYTES - Buffer.byteLength(notice, "utf8"),
  );
  const payload = Buffer.from(trimmed, "utf8").subarray(0, maxPayloadBytes).toString("utf8");
  return `${payload}${notice}`;
}

function summarizeDeliveryError(error: unknown): string {
  if (error instanceof Error) {
    return error.message || "error";
  }
  if (typeof error === "string") {
    return error;
  }
  if (error === undefined || error === null) {
    return "unknown error";
  }
  try {
    return JSON.stringify(error);
  } catch {
    return "error";
  }
}

function resolveParentStoreKey(parentSessionKey: string): string {
  const raw = parentSessionKey.trim();
  if (!raw) {
    return raw;
  }
  if (raw === "global" || raw === "unknown") {
    return raw;
  }
  if (raw.startsWith("agent:")) {
    return raw;
  }
  const cfg = loadConfig();
  const mainKey = normalizeMainKey(cfg.session?.mainKey);
  if (raw === "main" || raw === mainKey) {
    return resolveMainSessionKey(cfg);
  }
  const agentId = resolveAgentIdFromSessionKey(raw);
  return `agent:${agentId}:${raw}`;
}

function loadParentSessionEntry(parentSessionKey: string) {
  const cfg = loadConfig();
  const canonicalKey = resolveParentStoreKey(parentSessionKey);
  const agentId = resolveAgentIdFromSessionKey(canonicalKey);
  const storePath = resolveStorePath(cfg.session?.store, { agentId });
  const store = loadSessionStore(storePath);
  const entry = store[canonicalKey];
  return { cfg, entry, canonicalKey };
}

function buildStatusLabel(status: AcpCompletionStatus, error?: string): string {
  if (status === "ok") {
    return "completed successfully";
  }
  if (status === "timeout") {
    return "timed out";
  }
  if (status === "error") {
    return `failed: ${error || "unknown error"}`;
  }
  return "finished with unknown status";
}

function buildReplyInstruction(): string {
  return "Treat this as internal runtime context. Inspect the referenced ACP child session, update your formal task state if needed, and decide whether to report a user-facing progress or completion update.";
}

function buildTriggerMessage(events: AgentTaskCompletionInternalEvent[]): string {
  return formatAgentInternalEventsForPrompt(events) || ACP_COMPLETION_DEFAULT_MESSAGE;
}

async function readLatestAcpOutput(sessionKey: string): Promise<string | undefined> {
  const history = await callGateway<{ messages: Array<unknown> }>({
    method: "chat.history",
    params: { sessionKey, limit: 50 },
  });
  const filtered = stripToolMessages(Array.isArray(history?.messages) ? history.messages : []);
  for (let i = filtered.length - 1; i >= 0; i -= 1) {
    const candidate = filtered[i];
    if (!candidate || typeof candidate !== "object") {
      continue;
    }
    if ((candidate as { role?: unknown }).role !== "assistant") {
      continue;
    }
    const text = extractAssistantText(candidate);
    if (text?.trim()) {
      return text.trim();
    }
  }
  return undefined;
}

async function buildCompletionResultText(payload: AcpCompletionDispatchPayload): Promise<string> {
  const latestReply = await readLatestAcpOutput(payload.record.childSessionKey).catch(
    () => undefined,
  );
  if (latestReply?.trim()) {
    return capResultText(latestReply);
  }
  if (payload.snapshot.status === "error" && payload.snapshot.error?.trim()) {
    return capResultText(payload.snapshot.error);
  }
  if (payload.snapshot.status === "timeout") {
    return "ACP child run timed out before producing a final assistant reply.";
  }
  return "(no output)";
}

function buildCompletionEvent(params: {
  payload: AcpCompletionDispatchPayload;
  resultText: string;
}): AgentTaskCompletionInternalEvent {
  const { payload, resultText } = params;
  const { record, snapshot } = payload;
  return {
    type: "task_completion",
    source: "acp",
    childSessionKey: record.childSessionKey,
    childSessionId: record.childSessionId,
    childRunId: record.runId,
    workerAgentId: record.childAgentId,
    announceType: "acp completion callback",
    taskLabel: record.taskLabel?.trim() || `${record.childAgentId} ACP task`,
    status: snapshot.status,
    statusLabel: buildStatusLabel(snapshot.status, snapshot.error),
    result: resultText,
    replyInstruction: buildReplyInstruction(),
    receiptRef: record.receiptRef,
    dedupeKey: record.deliveryDedupKey,
  };
}

async function sendQueuedFollowup(item: AnnounceQueueItem) {
  await callGateway({
    method: "agent",
    params: {
      sessionKey: item.sessionKey,
      message: item.prompt,
      deliver: false,
      internalEvents: item.internalEvents,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: item.sourceSessionKey,
        sourceChannel: item.sourceChannel ?? "internal",
        sourceTool: item.sourceTool ?? ACP_COMPLETION_SOURCE_TOOL,
      },
      idempotencyKey: buildAnnounceIdempotencyKey(
        item.announceId ?? `${item.sessionKey}:${item.enqueuedAt}`,
      ),
    },
    timeoutMs: ACP_COMPLETION_TIMEOUT_MS,
  });
}

function maybeQueueAcpCompletion(params: {
  sessionKey: string;
  triggerMessage: string;
  steerMessage: string;
  internalEvents: AgentTaskCompletionInternalEvent[];
  announceId: string;
}): "queued" | "steered" | "none" {
  const { cfg, entry, canonicalKey } = loadParentSessionEntry(params.sessionKey);
  const sessionId = typeof entry?.sessionId === "string" ? entry.sessionId.trim() : "";
  if (!sessionId || !isEmbeddedPiRunActive(sessionId)) {
    return "none";
  }
  const queueSettings = resolveQueueSettings({
    cfg,
    channel: entry?.channel ?? entry?.lastChannel,
    sessionEntry: entry,
  });
  const shouldSteer = queueSettings.mode === "steer" || queueSettings.mode === "steer-backlog";
  if (shouldSteer && queueEmbeddedPiMessage(sessionId, params.steerMessage)) {
    return "steered";
  }
  const shouldQueue =
    queueSettings.mode === "followup" ||
    queueSettings.mode === "collect" ||
    queueSettings.mode === "steer-backlog" ||
    queueSettings.mode === "interrupt" ||
    queueSettings.mode === "queue" ||
    queueSettings.mode === "steer";
  if (!shouldQueue) {
    return "none";
  }
  enqueueAnnounce({
    key: canonicalKey,
    item: {
      announceId: params.announceId,
      prompt: params.triggerMessage,
      summaryLine: "ACP completion callback",
      internalEvents: params.internalEvents,
      enqueuedAt: Date.now(),
      sessionKey: canonicalKey,
      sourceSessionKey: params.internalEvents[0]?.childSessionKey,
      sourceChannel: "internal",
      sourceTool: ACP_COMPLETION_SOURCE_TOOL,
    },
    settings: queueSettings,
    send: sendQueuedFollowup,
  });
  return "queued";
}

async function sendAcpCompletionDirectly(params: {
  sessionKey: string;
  triggerMessage: string;
  internalEvents: AgentTaskCompletionInternalEvent[];
  idempotencyKey: string;
}) {
  await callGateway({
    method: "agent",
    params: {
      sessionKey: resolveParentStoreKey(params.sessionKey),
      message: params.triggerMessage,
      deliver: false,
      internalEvents: params.internalEvents,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: params.internalEvents[0]?.childSessionKey,
        sourceChannel: "internal",
        sourceTool: ACP_COMPLETION_SOURCE_TOOL,
      },
      idempotencyKey: params.idempotencyKey,
    },
    expectFinal: true,
    timeoutMs: ACP_COMPLETION_TIMEOUT_MS,
  });
}

export async function dispatchAcpCompletion(
  payload: AcpCompletionDispatchPayload,
): Promise<AcpCompletionDispatchResult> {
  const resultText = await buildCompletionResultText(payload);
  const event = buildCompletionEvent({ payload, resultText });
  const internalEvents = [event];
  const triggerMessage = ACP_COMPLETION_DEFAULT_MESSAGE;
  const steerMessage = buildTriggerMessage(internalEvents);
  const idempotencyKey = buildAnnounceIdempotencyKey(payload.record.deliveryDedupKey);
  const announceId = payload.record.deliveryDedupKey;
  const delivery = await runSubagentAnnounceDispatch({
    expectsCompletionMessage: false,
    queue: async () =>
      maybeQueueAcpCompletion({
        sessionKey: payload.record.parentSessionKey,
        triggerMessage,
        steerMessage,
        internalEvents,
        announceId,
      }),
    direct: async () => {
      try {
        await sendAcpCompletionDirectly({
          sessionKey: payload.record.parentSessionKey,
          triggerMessage,
          internalEvents,
          idempotencyKey,
        });
        return {
          delivered: true,
          path: "direct",
        };
      } catch (error) {
        return {
          delivered: false,
          path: "direct",
          error: summarizeDeliveryError(error),
        };
      }
    },
  });
  return {
    delivered: delivery.delivered,
    path: delivery.path,
    event,
    error: delivery.error,
  };
}
