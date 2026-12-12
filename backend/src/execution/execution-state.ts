import { ExecutionStatus } from "./execution.types.js";

const allowedTransitions: Readonly<
  Record<ExecutionStatus, readonly ExecutionStatus[]>
> = {
  CREATED: [
    ExecutionStatus.RUNNING,
    ExecutionStatus.FAILED,
    ExecutionStatus.CANCELLED,
    ExecutionStatus.TIMED_OUT,
  ],

  RUNNING: [
    ExecutionStatus.AWAITING_APPROVAL,
    ExecutionStatus.COMPLETED,
    ExecutionStatus.DENIED,
    ExecutionStatus.FAILED,
    ExecutionStatus.CANCELLED,
    ExecutionStatus.TIMED_OUT,
  ],

  AWAITING_APPROVAL: [
    ExecutionStatus.RUNNING,
    ExecutionStatus.VETOED,
    ExecutionStatus.DENIED,
    ExecutionStatus.FAILED,
    ExecutionStatus.CANCELLED,
    ExecutionStatus.TIMED_OUT,
  ],

  COMPLETED: [],
  VETOED: [],
  DENIED: [],
  FAILED: [],
  CANCELLED: [],
  TIMED_OUT: [],
};

export function isTerminalStatus(status: ExecutionStatus): boolean {
  return allowedTransitions[status].length === 0;
}

export function canTransition(
  current: ExecutionStatus,
  next: ExecutionStatus,
): boolean {
  return allowedTransitions[current].includes(next);
}

export function assertTransition(
  current: ExecutionStatus,
  next: ExecutionStatus,
): void {
  if (!canTransition(current, next)) {
    throw new Error(`Invalid execution transition: ${current} -> ${next}`);
  }
}
