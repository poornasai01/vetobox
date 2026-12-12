import { describe, expect, it } from "vitest";

import type { ExecutionRun, PendingApproval } from "../src/api/contracts";

import {
  canDecideApproval,
  describeApproval,
  formatCountdown,
  formatRefund,
  remainingApprovalSeconds,
} from "../src/playground/approval";

const requestedAt = "2026-12-12T10:00:00.000Z";

const expiresAt = "2026-12-12T10:02:00.000Z";

const now = Date.parse(requestedAt);

const approval: PendingApproval = {
  id: "approval-1",

  toolId: "billing.issue_refund",

  arguments: {
    chargeId: "CHG-002",
    amountCents: 450000,
  },

  policyId: "policy.refund_approval",

  reason: "The refund exceeds the $500 approval threshold.",

  impact: {
    refundCents: 450000,
    affectedRecordIds: [],
    recipientCount: 0,
  },

  requestedAt,
  expiresAt,
};

const run: ExecutionRun = {
  runId: "run-1",

  status: "AWAITING_APPROVAL",

  terminal: false,

  createdAt: requestedAt,

  startedAt: requestedAt,

  completedAt: null,

  result: null,

  resultAvailable: false,

  error: null,

  pendingApproval: approval,
};

describe("Approval countdown", () => {
  it("uses the server-provided deadline", () => {
    expect(remainingApprovalSeconds(expiresAt, now)).toBe(120);
  });

  it("accounts for elapsed time before rendering", () => {
    expect(remainingApprovalSeconds(expiresAt, now + 30000)).toBe(90);
  });

  it("rounds remaining fractional seconds upward", () => {
    expect(remainingApprovalSeconds(expiresAt, now + 119500)).toBe(1);
  });

  it("returns zero at the exact deadline", () => {
    expect(remainingApprovalSeconds(expiresAt, now + 120000)).toBe(0);
  });

  it("never returns negative remaining time", () => {
    expect(remainingApprovalSeconds(expiresAt, now + 150000)).toBe(0);
  });

  it("fails closed for a missing deadline", () => {
    expect(remainingApprovalSeconds(null, now)).toBe(0);
  });

  it("fails closed for an invalid timestamp", () => {
    expect(remainingApprovalSeconds("invalid-date", now)).toBe(0);
  });

  it("fails closed for an invalid current time", () => {
    expect(remainingApprovalSeconds(expiresAt, Number.NaN)).toBe(0);
  });

  it("formats remaining time consistently", () => {
    expect(formatCountdown(120)).toBe("02:00");

    expect(formatCountdown(65)).toBe("01:05");

    expect(formatCountdown(0)).toBe("00:00");

    expect(formatCountdown(-1)).toBe("00:00");
  });
});

describe("Approval decision validation", () => {
  it("permits an exact pending approval before expiry", () => {
    expect(canDecideApproval(run, approval.id, now)).toBe(true);
  });

  it("rejects a mismatched approval identifier", () => {
    expect(canDecideApproval(run, "another-approval", now)).toBe(false);
  });

  it("rejects an expired approval", () => {
    expect(canDecideApproval(run, approval.id, now + 120000)).toBe(false);
  });

  it("rejects decisions without a selected run", () => {
    expect(canDecideApproval(null, approval.id, now)).toBe(false);
  });

  it("rejects terminal executions", () => {
    expect(
      canDecideApproval(
        {
          ...run,
          status: "COMPLETED",
          terminal: true,
          pendingApproval: null,
        },
        approval.id,
        now,
      ),
    ).toBe(false);
  });

  it("rejects a non-pending execution", () => {
    expect(
      canDecideApproval(
        {
          ...run,
          status: "RUNNING",
        },
        approval.id,
        now,
      ),
    ).toBe(false);
  });

  it("rejects missing approval information", () => {
    expect(
      canDecideApproval(
        {
          ...run,
          pendingApproval: null,
        },
        approval.id,
        now,
      ),
    ).toBe(false);
  });

  it.each([
    { impact: null },
    { policyId: null },
    { reason: null },
    { expiresAt: null },
  ])("fails closed when required approval data is unavailable", (missing) => {
    expect(
      canDecideApproval(
        {
          ...run,

          pendingApproval: {
            ...approval,
            ...missing,
          },
        },
        approval.id,
        now,
      ),
    ).toBe(false);
  });
});

describe("Approval presentation", () => {
  it("formats trusted refund cents as US dollars", () => {
    expect(formatRefund(450000)).toBe("$4,500.00");

    expect(formatRefund(50000)).toBe("$500.00");

    expect(formatRefund(0)).toBe("$0.00");
  });

  it.each([
    ["billing.issue_refund", "Review refund"],
    ["billing.refund_invoice", "Review refund"],
    ["database.delete_records", "Review record deletion"],
    ["email.send_bulk_notification", "Review customer notification"],
    ["email.send_notification", "Review customer notification"],
    ["unknown.operation", "Review sensitive operation"],
  ])("describes %s", (toolId, expected) => {
    expect(
      describeApproval({
        ...approval,
        toolId,
      }),
    ).toBe(expected);
  });
});
