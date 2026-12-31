import type { PaidRunExecutionResult } from "@perca/core/shared";

/**
 * Identity- and session-scoped store for active/uncertain paid Treg runs and
 * in-flight `POST /enrich/treg/execute` promises (P1-Sec.2).
 *
 * Kept separate from `treg-enrich-dialog.tsx` so `BenchmarkWorkspace` can purge
 * client handoff state on logout/session transitions without pulling the lazy
 * `TregEnrichDialog` chunk into the main bundle.
 */
export interface PersistedTregRunRecord {
  runId: string;
  workspaceId: string;
  projectId: string;
  initialResult: PaidRunExecutionResult;
  approvedBrandIds: string[] | null;
  terminalResult: PaidRunExecutionResult | null;
}

export interface InFlightTregExecuteRecord {
  workspaceId: string;
  projectId: string;
  approvedBrandIds: string[];
  promise: Promise<void>;
}

export const persistedTregRunsByScope = new Map<
  string,
  PersistedTregRunRecord
>();
export const inFlightTregExecutesByScope = new Map<
  string,
  InFlightTregExecuteRecord
>();
const tregExecuteScopeListeners = new Map<string, Set<() => void>>();

let tregSessionEpoch = 0;

export function getTregSessionEpoch(): number {
  return tregSessionEpoch;
}

export function buildTregSessionScopeKey(
  sessionIdentityKey: string,
  workspaceId: string,
  projectId: string,
): string {
  return `${sessionIdentityKey}::${workspaceId}::${projectId}`;
}

export function subscribeTregExecuteScope(
  scopeKey: string,
  listener: () => void,
): () => void {
  let set = tregExecuteScopeListeners.get(scopeKey);
  if (!set) {
    set = new Set();
    tregExecuteScopeListeners.set(scopeKey, set);
  }
  set.add(listener);
  return () => {
    const existing = tregExecuteScopeListeners.get(scopeKey);
    if (!existing) return;
    existing.delete(listener);
    if (existing.size === 0) {
      tregExecuteScopeListeners.delete(scopeKey);
    }
  };
}

export function notifyTregExecuteScope(scopeKey: string): void {
  const listeners = tregExecuteScopeListeners.get(scopeKey);
  if (!listeners) return;
  for (const fn of [...listeners]) {
    fn();
  }
}

/**
 * Clears all client-side Treg persisted & in-flight handoff records and bumps
 * the session epoch so delayed execute responses from prior sessions can never
 * repopulate client handoff maps or invoke parent callbacks (P1-Sec.2).
 */
export function clearAllPersistedTregRuns(): void {
  tregSessionEpoch += 1;
  persistedTregRunsByScope.clear();
  inFlightTregExecutesByScope.clear();
  tregExecuteScopeListeners.clear();
}
