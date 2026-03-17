import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { loadJsonFile, saveJsonFile } from "../infra/json-file.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.js";
import type { AcpCompletionRunRecord } from "./acp-completion-registry.types.js";

type PersistedAcpCompletionRegistry = {
  version: 1;
  runs: Record<string, AcpCompletionRunRecord>;
};

const REGISTRY_VERSION = 1 as const;

function resolveAcpCompletionStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OPENCLAW_STATE_DIR?.trim();
  if (explicit) {
    return resolveStateDir(env);
  }
  if (env.VITEST || env.NODE_ENV === "test") {
    return path.join(os.tmpdir(), "openclaw-test-state", String(process.pid));
  }
  return resolveStateDir(env);
}

export function resolveAcpCompletionRegistryPath(): string {
  return path.join(resolveAcpCompletionStateDir(process.env), "acp-completion", "runs.json");
}

export function loadAcpCompletionRegistryFromDisk(): Map<string, AcpCompletionRunRecord> {
  const pathname = resolveAcpCompletionRegistryPath();
  const raw = loadJsonFile(pathname);
  if (!raw || typeof raw !== "object") {
    return new Map();
  }
  const record = raw as Partial<PersistedAcpCompletionRegistry>;
  if (record.version !== REGISTRY_VERSION) {
    return new Map();
  }
  const runsRaw = record.runs;
  if (!runsRaw || typeof runsRaw !== "object") {
    return new Map();
  }
  const out = new Map<string, AcpCompletionRunRecord>();
  for (const [runId, entry] of Object.entries(runsRaw)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const typed = entry as AcpCompletionRunRecord;
    const normalizedRunId = typeof typed.runId === "string" ? typed.runId.trim() : "";
    const childSessionKey =
      typeof typed.childSessionKey === "string" ? typed.childSessionKey.trim() : "";
    const parentSessionKey =
      typeof typed.parentSessionKey === "string" ? typed.parentSessionKey.trim() : "";
    if (!normalizedRunId || !childSessionKey || !parentSessionKey) {
      continue;
    }
    out.set(runId, {
      ...typed,
      runId: normalizedRunId,
      childSessionKey,
      parentSessionKey,
      requesterOrigin: normalizeDeliveryContext(typed.requesterOrigin),
    });
  }
  return out;
}

export function saveAcpCompletionRegistryToDisk(runs: Map<string, AcpCompletionRunRecord>) {
  const pathname = resolveAcpCompletionRegistryPath();
  const serialized: Record<string, AcpCompletionRunRecord> = {};
  for (const [runId, entry] of runs.entries()) {
    serialized[runId] = entry;
  }
  const out: PersistedAcpCompletionRegistry = {
    version: REGISTRY_VERSION,
    runs: serialized,
  };
  saveJsonFile(pathname, out);
}
