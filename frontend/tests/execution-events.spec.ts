import { describe, expect, it } from "vitest";

import {
  decodeExecutionEvent,
  decodeStreamSnapshot,
  isPendingInvocation,
  isTerminalStatus,
} from "../src/api/execution-events";

import type { AuditEvent, ExecutionRun } from "../src/api/contracts";

const timestamp = "2026-12-12T10:00:00.000Z";

const requestEvent: AuditEvent = {
  runId: "run-1",

  eventId: 7,

  eventType: "approval.requested",

  payload: {
    approvalId: "approval-1",

    toolId: "billing.issue_refund",

    policyId: "policy.refund_approval",

    refundCents: 450000,

    affectedRecordCount: 0,

    recipientCount: 0,
  },

  occurredAt: timestamp,
};

const pendingRun: ExecutionRun = {
  runId: "run-1",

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

    arguments: {
      amountCents: 450000,
    },

    policyId: "policy.refund_approval",

    reason: "Approval required.",

    impact: {
      refundCents: 450000,
      affectedRecordIds: [],
      recipientCount: 0,
    },

    requestedAt: timestamp,

    expiresAt: timestamp,
  },
};

const snapshot = {
  runId: "run-1",

  status: "AWAITING_APPROVAL",

  createdAt: timestamp,

  startedAt: timestamp,

  completedAt: null,

  errorCode: null,

  latestEventId: 7,

  pendingApproval: {
    id: "approval-1",

    toolId: "billing.issue_refund",

    policyId: "policy.refund_approval",

    refundCents: 450000,

    affectedRecordCount: 0,

    recipientCount: 0,

    requestedAt: timestamp,

    expiresAt: timestamp,
  },
};

describe("Execution stream contracts", () => {
  it("decodes an authentic approval request envelope", () => {
    expect(
      decodeExecutionEvent(
        JSON.stringify(requestEvent),
        "approval.requested",
        "run-1",
        "7",
      ),
    ).toEqual(requestEvent);
  });

  it("rejects malformed JSON", () => {
    expect(
      decodeExecutionEvent("{invalid", "approval.requested", "run-1", "7"),
    ).toBeNull();
  });

  it("rejects events from another run", () => {
    expect(
      decodeExecutionEvent(
        JSON.stringify(requestEvent),
        "approval.requested",
        "run-2",
        "7",
      ),
    ).toBeNull();
  });

  it("rejects mismatched named events", () => {
    expect(
      decodeExecutionEvent(
        JSON.stringify(requestEvent),
        "tool.called",
        "run-1",
        "7",
      ),
    ).toBeNull();
  });

  it("rejects mismatched SSE sequence identifiers", () => {
    expect(
      decodeExecutionEvent(
        JSON.stringify(requestEvent),
        "approval.requested",
        "run-1",
        "8",
      ),
    ).toBeNull();
  });

  it("rejects invalid event payloads", () => {
    expect(
      decodeExecutionEvent(
        JSON.stringify({
          ...requestEvent,
          payload: {
            approvalId: "approval-1",
          },
        }),
        "approval.requested",
        "run-1",
        "7",
      ),
    ).toBeNull();
  });

  it("rejects unexpected approval payload fields", () => {
    expect(
      decodeExecutionEvent(
        JSON.stringify({
          ...requestEvent,
          payload: {
            ...snapshot.pendingApproval,
            approvalId: "approval-1",
            rawSecret: "unexpected",
          },
        }),
        "approval.requested",
        "run-1",
        "7",
      ),
    ).toBeNull();
  });

  it("decodes the initial server snapshot", () => {
    expect(decodeStreamSnapshot(JSON.stringify(snapshot), "run-1")).toEqual(
      snapshot,
    );
  });

  it("rejects snapshots from unrelated runs", () => {
    expect(decodeStreamSnapshot(JSON.stringify(snapshot), "run-2")).toBeNull();
  });

  it("rejects invalid snapshot cursors", () => {
    expect(
      decodeStreamSnapshot(
        JSON.stringify({
          ...snapshot,
          latestEventId: -1,
        }),
        "run-1",
      ),
    ).toBeNull();
  });

  it("identifies the exact pending invocation", () => {
    expect(isPendingInvocation(requestEvent, pendingRun)).toBe(true);
  });

  it("does not highlight an earlier approval", () => {
    expect(
      isPendingInvocation(requestEvent, {
        ...pendingRun,

        pendingApproval: {
          ...pendingRun.pendingApproval!,
          id: "approval-2",
        },
      }),
    ).toBe(false);
  });

  it("does not highlight approvals from another run", () => {
    expect(
      isPendingInvocation(requestEvent, {
        ...pendingRun,
        runId: "run-2",
      }),
    ).toBe(false);
  });

  it("does not highlight a resolved execution", () => {
    expect(
      isPendingInvocation(requestEvent, {
        ...pendingRun,
        status: "CANCELLED",
        terminal: true,
        pendingApproval: null,
      }),
    ).toBe(false);
  });

  it("recognizes terminal and nonterminal statuses", () => {
    expect(isTerminalStatus("COMPLETED")).toBe(true);

    expect(isTerminalStatus("VETOED")).toBe(true);

    expect(isTerminalStatus("CANCELLED")).toBe(true);

    expect(isTerminalStatus("RUNNING")).toBe(false);

    expect(isTerminalStatus("AWAITING_APPROVAL")).toBe(false);
  });
});
