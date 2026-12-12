import { describe, expect, it } from "vitest";

import type { ExecutionRun } from "../src/api/contracts";

import {
  hasCompleteReplay,
  isAmbiguousFailure,
  isSameApproval,
  pendingRuns,
  streamRetryDelay,
} from "../src/playground/reliability";

const timestamp = "2026-12-12T10:00:00.000Z";

const pending: ExecutionRun = {
  runId: "run-1",
  latestEventId: 12,
  status: "AWAITING_APPROVAL",
  terminal: false,
  createdAt: timestamp,
  startedAt: timestamp,
  completedAt: null,
  result: null,
  resultAvailable: false,
  error: null,
  pendingApproval: {
    id: "approval-1",
    toolId: "billing.issue_refund",
    arguments: { amountCents: 450000 },
    policyId: "policy.refund_approval",
    reason: "Approval required.",
    impact: {
      refundCents: 450000,
      affectedRecordIds: [],
      recipientCount: 0,
    },
    requestedAt: timestamp,
    expiresAt: "2026-12-12T10:02:00.000Z",
  },
};

const completed: ExecutionRun = {
  ...pending,
  latestEventId: 18,
  status: "COMPLETED",
  terminal: true,
  completedAt: timestamp,
  pendingApproval: null,
};

describe("Stream reconnection reliability", () => {
  it("starts reconnecting after 500 milliseconds", () => {
    expect(streamRetryDelay(0)).toBe(500);
  });

  it("uses exponential retry delays", () => {
    expect([0, 1, 2, 3, 4].map(streamRetryDelay)).toEqual([
      500, 1000, 2000, 4000, 8000,
    ]);
  });

  it("caps reconnect delays at eight seconds", () => {
    expect(streamRetryDelay(20)).toBe(8000);
  });

  it("accepts a complete event replay", () => {
    expect(hasCompleteReplay(12, 12)).toBe(true);
  });

  it("rejects an incomplete event replay", () => {
    expect(hasCompleteReplay(11, 12)).toBe(false);
  });

  it("accepts replay beyond the initial revision", () => {
    expect(hasCompleteReplay(18, 12)).toBe(true);
  });

  it("rejects invalid replay cursors", () => {
    expect(hasCompleteReplay(-1, 12)).toBe(false);
    expect(hasCompleteReplay(12, -1)).toBe(false);
    expect(hasCompleteReplay(1.5, 1)).toBe(false);
  });
});

describe("Execution recovery reliability", () => {
  it.each([0, 500, 502, 503, 504])(
    "treats status %i as an uncertain submission",
    (status) => {
      expect(isAmbiguousFailure(status)).toBe(true);
    },
  );

  it.each([400, 401, 403, 409, 429])(
    "does not classify status %i as a network or server failure",
    (status) => {
      expect(isAmbiguousFailure(status)).toBe(false);
    },
  );

  it("filters nonterminal executions from history", () => {
    expect(pendingRuns([completed, pending])).toEqual([pending]);
  });

  it("preserves server ordering for active executions", () => {
    const second = {
      ...pending,
      runId: "run-2",
    };

    expect(pendingRuns([second, completed, pending])).toEqual([
      second,
      pending,
    ]);
  });

  it("recognizes an unchanged pending approval", () => {
    expect(isSameApproval(pending, pending)).toBe(true);
  });

  it("distinguishes a replacement approval", () => {
    expect(
      isSameApproval(pending, {
        ...pending,
        pendingApproval: {
          ...pending.pendingApproval!,
          id: "approval-2",
        },
      }),
    ).toBe(false);
  });

  it("distinguishes a completed execution", () => {
    expect(isSameApproval(pending, completed)).toBe(false);
  });

  it("rejects approval matches from another run", () => {
    expect(
      isSameApproval(pending, {
        ...pending,
        runId: "run-2",
      }),
    ).toBe(false);
  });
});
