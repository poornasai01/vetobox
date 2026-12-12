import { describe, expect, it } from "vitest";

import {
  assertTransition,
  canTransition,
  isTerminalStatus,
} from "../../src/execution/execution-state.js";

import { ExecutionStatus as Status } from "../../src/execution/execution.types.js";

describe("Execution state machine", () => {
  it("allows an execution to start", () => {
    expect(canTransition(Status.CREATED, Status.RUNNING)).toBe(true);
  });

  it("allows a running execution to suspend", () => {
    expect(canTransition(Status.RUNNING, Status.AWAITING_APPROVAL)).toBe(true);
  });

  it("allows a suspended execution to resume", () => {
    expect(canTransition(Status.AWAITING_APPROVAL, Status.RUNNING)).toBe(true);
  });

  it("allows a suspended execution to be vetoed", () => {
    expect(canTransition(Status.AWAITING_APPROVAL, Status.VETOED)).toBe(true);
  });

  it("allows running execution to complete", () => {
    expect(canTransition(Status.RUNNING, Status.COMPLETED)).toBe(true);
  });

  it("rejects completion before execution starts", () => {
    expect(canTransition(Status.CREATED, Status.COMPLETED)).toBe(false);
  });

  it("rejects completion while approval is pending", () => {
    expect(canTransition(Status.AWAITING_APPROVAL, Status.COMPLETED)).toBe(
      false,
    );
  });

  it("rejects suspension before execution starts", () => {
    expect(canTransition(Status.CREATED, Status.AWAITING_APPROVAL)).toBe(false);
  });

  it.each([
    Status.COMPLETED,
    Status.VETOED,
    Status.DENIED,
    Status.FAILED,
    Status.CANCELLED,
    Status.TIMED_OUT,
  ])("prevents transitions from terminal state %s", (status) => {
    expect(isTerminalStatus(status)).toBe(true);

    for (const next of Object.values(Status)) {
      expect(canTransition(status, next)).toBe(false);
    }
  });

  it("identifies active execution states", () => {
    expect(isTerminalStatus(Status.CREATED)).toBe(false);
    expect(isTerminalStatus(Status.RUNNING)).toBe(false);

    expect(isTerminalStatus(Status.AWAITING_APPROVAL)).toBe(false);
  });

  it("throws when an invalid transition is attempted", () => {
    expect(() => assertTransition(Status.VETOED, Status.RUNNING)).toThrow(
      "Invalid execution transition: VETOED -> RUNNING",
    );
  });
});
