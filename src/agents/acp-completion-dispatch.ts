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
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import {
  deliveryContextFromSession,
  mergeDeliveryContext,
  normalizeDeliveryContext,
  type DeliveryContext,
} from "../utils/delivery-context.js";
import { isDeliverableMessageChannel, isInternalMessageChannel } from "../utils/message-channel.js";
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
import { getSubagentDepthFromSessionStore } from "./subagent-depth.js";
import { extractAssistantText, stripToolMessages } from "./tools/sessions-helpers.js";

const ACP_COMPLETION_TIMEOUT_MS = 90_000;
const ACP_COMPLETION_RESULT_MAX_BYTES = 64 * 1024;
const ACP_COMPLETION_SOURCE_TOOL = "acp_completion_callback";
const ACP_COMPLETION_DEFAULT_MESSAGE =
  "Handle the attached ACP completion event and continue orchestration.";
const ACP_COMPLETION_USER_DELIVERY_MESSAGE =
  "Handle the attached ACP completion event and send the appropriate user-facing update now.";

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

type DeliveryContextSource = Parameters<typeof deliveryContextFromSession>[0];

type AcpParentDispatchContext = ReturnType<typeof loadParentSessionEntry> & {
  requesterIsInternal: boolean;
  directOrigin?: DeliveryContext;
};

function isInternalAcpParentSession(sessionKey: string): boolean {
  return getSubagentDepthFromSessionStore(sessionKey) >= 1 || isCronSessionKey(sessionKey);
}

function resolveAcpParentOrigin(
  entry?: DeliveryContextSource,
  requesterOrigin?: DeliveryContext,
): DeliveryContext | undefined {
  const normalizedRequester = normalizeDeliveryContext(requesterOrigin);
  const normalizedEntry = deliveryContextFromSession(entry);
  if (normalizedRequester?.channel && isInternalMessageChannel(normalizedRequester.channel)) {
    return mergeDeliveryContext(
      {
        accountId: normalizedRequester.accountId,
        threadId: normalizedRequester.threadId,
      },
      normalizedEntry,
    );
  }
  let entryForMerge = normalizedEntry;
  if (
    normalizedRequester?.to &&
    normalizedRequester.threadId == null &&
    normalizedEntry?.threadId != null
  ) {
    const { threadId: _ignore, ...rest } = normalizedEntry;
    entryForMerge = rest;
  }
  return mergeDeliveryContext(normalizedRequester, entryForMerge);
}

function resolveAcpParentDispatchContext(
  parentSessionKey: string,
  requesterOrigin?: DeliveryContext,
): AcpParentDispatchContext {
  const parent = loadParentSessionEntry(parentSessionKey);
  return {
    ...parent,
    requesterIsInternal: isInternalAcpParentSession(parent.canonicalKey),
    directOrigin: resolveAcpParentOrigin(parent.entry, requesterOrigin),
  };
}

function buildAcpQueueKey(sessionKey: string, origin?: DeliveryContext): string {
  const accountId = typeof origin?.accountId === "string" ? origin.accountId.trim() : "";
  if (!accountId) {
    return sessionKey;
  }
  return `${sessionKey}:acct:${accountId}`;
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

function buildReplyInstruction(expectsCompletionMessage: boolean): string {
  if (expectsCompletionMessage) {
    return "A completed ACP child task is ready for user delivery. Convert the result above into your normal assistant voice and send that user-facing update now. Keep this internal context private and do not copy the internal event text verbatim.";
  }
  return "Treat this as internal runtime context. Inspect the referenced ACP child session, update your formal task state if needed, and decide whether to report a user-facing progress or completion update.";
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
  expectsCompletionMessage: boolean;
}): AgentTaskCompletionInternalEvent {
  const { payload, resultText, expectsCompletionMessage } = params;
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
    replyInstruction: buildReplyInstruction(expectsCompletionMessage),
    receiptRef: record.receiptRef,
    dedupeKey: record.deliveryDedupKey,
  };
}

async function sendQueuedFollowup(item: AnnounceQueueItem) {
  const requesterIsInternal = isInternalAcpParentSession(item.sessionKey);
  const directOrigin = normalizeDeliveryContext(item.origin);
  const directChannelRaw =
    typeof directOrigin?.channel === "string" ? directOrigin.channel.trim() : "";
  const directChannel =
    directChannelRaw && isDeliverableMessageChannel(directChannelRaw) ? directChannelRaw : "";
  const directTo = typeof directOrigin?.to === "string" ? directOrigin.to.trim() : "";
  const shouldDeliverExternally =
    !requesterIsInternal && Boolean(directChannel) && Boolean(directTo);
  const threadId =
    directOrigin?.threadId != null && directOrigin.threadId !== ""
      ? String(directOrigin.threadId)
      : undefined;
  await callGateway({
    method: "agent",
    params: {
      sessionKey: item.sessionKey,
      message: item.prompt,
      channel: shouldDeliverExternally ? directChannel : undefined,
      accountId: shouldDeliverExternally ? directOrigin?.accountId : undefined,
      to: shouldDeliverExternally ? directTo : undefined,
      threadId: shouldDeliverExternally ? threadId : undefined,
      deliver: shouldDeliverExternally,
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
  parent: AcpParentDispatchContext;
  triggerMessage: string;
  steerMessage: string;
  internalEvents: AgentTaskCompletionInternalEvent[];
  announceId: string;
}): "queued" | "steered" | "none" {
  const { cfg, entry, canonicalKey, directOrigin } = params.parent;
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
    key: buildAcpQueueKey(canonicalKey, directOrigin),
    item: {
      announceId: params.announceId,
      prompt: params.triggerMessage,
      summaryLine: "ACP completion callback",
      internalEvents: params.internalEvents,
      enqueuedAt: Date.now(),
      sessionKey: canonicalKey,
      origin: directOrigin,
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
  parent: AcpParentDispatchContext;
  triggerMessage: string;
  internalEvents: AgentTaskCompletionInternalEvent[];
  idempotencyKey: string;
  expectsCompletionMessage: boolean;
}) {
  const directOrigin = normalizeDeliveryContext(params.parent.directOrigin);
  const directChannelRaw =
    typeof directOrigin?.channel === "string" ? directOrigin.channel.trim() : "";
  const directChannel =
    directChannelRaw && isDeliverableMessageChannel(directChannelRaw) ? directChannelRaw : "";
  const directTo = typeof directOrigin?.to === "string" ? directOrigin.to.trim() : "";
  const hasDeliverableDirectTarget = Boolean(directChannel) && Boolean(directTo);
  const shouldDeliverExternally =
    !params.parent.requesterIsInternal &&
    params.expectsCompletionMessage &&
    hasDeliverableDirectTarget;
  const threadId =
    directOrigin?.threadId != null && directOrigin.threadId !== ""
      ? String(directOrigin.threadId)
      : undefined;
  await callGateway({
    method: "agent",
    params: {
      sessionKey: params.parent.canonicalKey,
      message: params.triggerMessage,
      channel: shouldDeliverExternally ? directChannel : undefined,
      accountId: shouldDeliverExternally ? directOrigin?.accountId : undefined,
      to: shouldDeliverExternally ? directTo : undefined,
      threadId: shouldDeliverExternally ? threadId : undefined,
      deliver: shouldDeliverExternally,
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
  const parent = resolveAcpParentDispatchContext(
    payload.record.parentSessionKey,
    payload.record.requesterOrigin,
  );
  const expectsCompletionMessage = !parent.requesterIsInternal;
  const resultText = await buildCompletionResultText(payload);
  const event = buildCompletionEvent({
    payload,
    resultText,
    expectsCompletionMessage,
  });
  const internalEvents = [event];
  const triggerMessage = expectsCompletionMessage
    ? ACP_COMPLETION_USER_DELIVERY_MESSAGE
    : ACP_COMPLETION_DEFAULT_MESSAGE;
  const steerMessage = formatAgentInternalEventsForPrompt(internalEvents) || triggerMessage;
  const idempotencyKey = buildAnnounceIdempotencyKey(payload.record.deliveryDedupKey);
  const announceId = payload.record.deliveryDedupKey;
  const delivery = await runSubagentAnnounceDispatch({
    expectsCompletionMessage,
    queue: async () =>
      maybeQueueAcpCompletion({
        parent,
        triggerMessage,
        steerMessage,
        internalEvents,
        announceId,
      }),
    direct: async () => {
      try {
        await sendAcpCompletionDirectly({
          parent,
          triggerMessage,
          internalEvents,
          idempotencyKey,
          expectsCompletionMessage,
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
