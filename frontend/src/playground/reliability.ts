import type { ExecutionRun } from "../api/contracts";

export const MAX_STREAM_RETRIES = 6;

export function streamRetryDelay(attempt: number): number {
  const index = Math.max(0, Math.min(Math.floor(attempt), MAX_STREAM_RETRIES));

  return Math.min(500 * 2 ** index, 8000);
}

export function hasCompleteReplay(
  highestContiguousId: number,
  latestEventId: number,
): boolean {
  return (
    Number.isSafeInteger(highestContiguousId) &&
    Number.isSafeInteger(latestEventId) &&
    highestContiguousId >= 0 &&
    latestEventId >= 0 &&
    highestContiguousId >= latestEventId
  );
}

export function isAmbiguousFailure(status: number): boolean {
  return status === 0 || status >= 500;
}

export function pendingRuns(runs: ExecutionRun[]): ExecutionRun[] {
  return runs.filter((run) => !run.terminal);
}

export function isSameApproval(
  previous: ExecutionRun,
  current: ExecutionRun,
): boolean {
  return Boolean(
    previous.runId === current.runId &&
    previous.pendingApproval &&
    current.status === "AWAITING_APPROVAL" &&
    current.pendingApproval?.id === previous.pendingApproval.id,
  );
}
