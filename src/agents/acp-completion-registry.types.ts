import type { DeliveryContext } from "../utils/delivery-context.js";
import type { AgentTaskCompletionInternalEvent } from "./internal-events.js";

export type AcpCompletionStatus = "ok" | "timeout" | "error" | "unknown";

export type AcpCompletionDeliveryPath = "queued" | "steered" | "direct" | "none";

export type AcpCompletionSpawnMode = "run" | "session";

export type AcpCompletionRunRecord = {
  runId: string;
  childSessionKey: string;
  childSessionId?: string;
  childAgentId: string;
  parentSessionKey: string;
  requesterOrigin?: DeliveryContext;
  taskLabel?: string;
  spawnMode: AcpCompletionSpawnMode;
  registeredAt: number;
  terminalObservedAt?: number;
  completionDeliveredAt?: number;
  deliveryAttemptCount?: number;
  deliveryDedupKey: string;
  status?: AcpCompletionStatus;
  error?: string;
  receiptRef?: string;
  lastDeliveryError?: string;
};

export type AcpCompletionWaitSnapshot = {
  status: AcpCompletionStatus;
  startedAt?: number;
  endedAt?: number;
  error?: string;
};

export type AcpCompletionDispatchPayload = {
  record: AcpCompletionRunRecord;
  snapshot: AcpCompletionWaitSnapshot;
};

export type AcpCompletionDispatchResult = {
  delivered: boolean;
  path: AcpCompletionDeliveryPath;
  event?: AgentTaskCompletionInternalEvent;
  error?: string;
};

export function buildAcpCompletionDedupKey(params: {
  childSessionKey: string;
  childRunId: string;
}): string {
  return `acp:v1:${params.childSessionKey}:${params.childRunId}`;
}
