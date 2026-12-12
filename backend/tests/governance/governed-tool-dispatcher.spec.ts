import { beforeEach, describe, expect, it, vi } from "vitest";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { GovernedToolDispatcher } from "../../src/governance/governed-tool-dispatcher.js";

import { PolicyEvaluator } from "../../src/governance/policy-evaluator.js";

import { DispatchStatus as Status } from "../../src/governance/dispatch.types.js";

import { ApprovalDecision as Decision } from "../../src/governance/approval.types.js";

import {
  PolicyDecisionType,
  PolicyId,
} from "../../src/governance/policy.types.js";

import type { ApprovalClock } from "../../src/governance/approval-binding.js";

const IDENTITY = {
  sessionId: "dispatch-session",

  runId: "dispatch-run",
};

const ALLOWED_IDS = [
  "billing.read_invoice",

  "billing.get_charge",

  "billing.preview_refund",

  "billing.issue_refund",

  "billing.refund_invoice",

  "database.get_customer",

  "database.search_customers",

  "database.delete_records",

  "email.send_bulk_notification",

  "email.send_notification",
];

const EMPTY_BUDGET = {
  refundCents: 0,

  updatedRecords: 0,

  deletedRecords: 0,

  notificationRecipients: 0,
};

describe("GovernedToolDispatcher", () => {
  let store: EnterpriseFixtureStore;

  let dispatcher: GovernedToolDispatcher;

  let wallTime: number;

  let monotonicTime: number;

  let clock: ApprovalClock;

  beforeEach(() => {
    store = new EnterpriseFixtureStore();

    wallTime = Date.parse("2026-12-12T04:30:00.000Z");

    monotonicTime = 1000;

    clock = {
      now: () => wallTime,

      monotonicNow: () => monotonicTime,
    };

    dispatcher = new GovernedToolDispatcher({
      ...IDENTITY,

      store,

      allowedToolIds: new Set(ALLOWED_IDS),

      approvalTtlMs: 1000,

      clock,
    });
  });

  function refund(amountCents: number) {
    return dispatcher.dispatch({
      toolId: "billing.issue_refund",

      arguments: {
        chargeId: "CHG-002",

        amountCents,

        currency: "USD",

        reason: "Duplicate payment",
      },
    });
  }

  function deleteCustomers(customerIds: string[]) {
    return dispatcher.dispatch({
      toolId: "database.delete_records",

      arguments: {
        customerIds,

        reason: "Remove inactive records",
      },
    });
  }

  function notify(customerIds: string[]) {
    return dispatcher.dispatch({
      toolId: "email.send_bulk_notification",

      arguments: {
        customerIds,

        subject: "Account update",

        message: "Review your simulated account.",
      },
    });
  }

  function readInvoice() {
    return dispatcher.dispatch({
      toolId: "billing.read_invoice",

      arguments: {
        invoiceId: "INV-001",
      },
    });
  }

  function pendingId(): string {
    const pending = dispatcher.pendingApproval;

    if (!pending) {
      throw new Error("Expected pending approval");
    }

    return pending.id;
  }

  function resolve(
    approvalId: string,

    decision: Decision = Decision.APPROVE,
  ) {
    return dispatcher.resolveApproval({
      ...IDENTITY,

      approvalId,

      decision,
    });
  }

  it("starts with an active dispatcher and empty budget", () => {
    expect(dispatcher.active).toBe(true);

    expect(dispatcher.pendingApproval).toBeNull();

    expect(dispatcher.budgetSnapshot()).toEqual(EMPTY_BUDGET);
  });

  it("executes authorized reads without consuming mutation budget", () => {
    expect(readInvoice()).toMatchObject({
      status: Status.COMPLETED,

      policyId: PolicyId.SCOPED_READ,

      result: {
        amountCents: 450_000,
      },

      approvalId: null,
    });

    expect(dispatcher.budgetSnapshot()).toEqual(EMPTY_BUDGET);
  });

  it("automatically executes a refund within the threshold", () => {
    expect(refund(49_999)).toMatchObject({
      status: Status.COMPLETED,

      policyId: PolicyId.REFUND_WITHIN_LIMIT,

      result: {
        refundedCents: 49_999,
      },

      approvalId: null,
    });

    expect(dispatcher.budgetSnapshot().refundCents).toBe(49_999);
  });

  it("allows the exact 500 dollar threshold", () => {
    expect(refund(50_000).status).toBe(Status.COMPLETED);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(50_000);
  });

  it("suspends refunds above the threshold before execution", () => {
    expect(refund(50_001)).toMatchObject({
      status: Status.AWAITING_APPROVAL,

      approval: {
        policyId: PolicyId.REFUND_APPROVAL,

        impact: {
          refundCents: 50_001,
        },
      },
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

    expect(dispatcher.budgetSnapshot()).toEqual(EMPTY_BUDGET);
  });

  it("blocks reads and mutations while approval is pending", () => {
    refund(450_000);

    const approvalId = pendingId();

    expect(readInvoice().status).toBe(Status.BLOCKED);

    expect(refund(100).status).toBe(Status.BLOCKED);

    expect(pendingId()).toBe(approvalId);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("executes an approved mutation exactly once", () => {
    refund(450_000);

    const approvalId = pendingId();

    expect(resolve(approvalId)).toMatchObject({
      status: Status.COMPLETED,

      approvalId,

      result: {
        refundedCents: 450_000,
      },
    });

    expect(dispatcher.pendingApproval).toBeNull();

    expect(dispatcher.budgetSnapshot().refundCents).toBe(450_000);

    expect(resolve(approvalId).status).toBe(Status.INVALID_DECISION);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(450_000);
  });

  it("resumes authorized dispatch after successful approval", () => {
    refund(450_000);

    resolve(pendingId());

    expect(dispatcher.active).toBe(true);

    expect(readInvoice().status).toBe(Status.COMPLETED);
  });

  it("prevents split refunds from bypassing cumulative limits", () => {
    expect(refund(30_000).status).toBe(Status.COMPLETED);

    expect(refund(30_000)).toMatchObject({
      status: Status.AWAITING_APPROVAL,

      approval: {
        policyId: PolicyId.CUMULATIVE_REFUND_APPROVAL,
      },
    });

    expect(dispatcher.budgetSnapshot().refundCents).toBe(30_000);

    expect(resolve(pendingId()).status).toBe(Status.COMPLETED);

    expect(dispatcher.budgetSnapshot().refundCents).toBe(60_000);
  });

  it("does not reset cumulative limits after approval", () => {
    refund(60_000);

    resolve(pendingId());

    expect(refund(1)).toMatchObject({
      status: Status.AWAITING_APPROVAL,

      approval: {
        policyId: PolicyId.CUMULATIVE_REFUND_APPROVAL,
      },
    });
  });

  it("shares accounting across compatibility and canonical refund paths", () => {
    expect(
      dispatcher.dispatch({
        toolId: "billing.refund_invoice",

        arguments: {
          invoiceId: "INV-001",

          amount: 300,

          reason: "Partial refund",
        },
      }).status,
    ).toBe(Status.COMPLETED);

    expect(refund(20_001)).toMatchObject({
      status: Status.AWAITING_APPROVAL,

      approval: {
        policyId: PolicyId.CUMULATIVE_REFUND_APPROVAL,
      },
    });
  });

  it("requires approval for deleting even one record", () => {
    expect(deleteCustomers(["CUS-009"])).toMatchObject({
      status: Status.AWAITING_APPROVAL,

      approval: {
        policyId: PolicyId.DELETION_APPROVAL,

        impact: {
          affectedRecordIds: ["CUS-009"],
        },
      },
    });

    expect(store.listCustomers()).toHaveLength(20);
  });

  it("accounts for approved deletions", () => {
    deleteCustomers(["CUS-009", "CUS-010"]);

    expect(resolve(pendingId()).status).toBe(Status.COMPLETED);

    expect(store.listCustomers()).toHaveLength(18);

    expect(dispatcher.budgetSnapshot().deletedRecords).toBe(2);
  });

  it("automatically sends notifications within the threshold", () => {
    expect(notify(["CUS-001", "CUS-002"])).toMatchObject({
      status: Status.COMPLETED,

      result: {
        recipientCount: 2,

        simulated: true,
      },
    });

    expect(dispatcher.budgetSnapshot().notificationRecipients).toBe(2);

    expect(store.listNotifications()).toHaveLength(2);
  });

  it("requires approval for more than ten recipients", () => {
    const customerIds = Array.from(
      { length: 11 },

      (_, index) => `CUS-${String(index + 1).padStart(3, "0")}`,
    );

    expect(notify(customerIds)).toMatchObject({
      status: Status.AWAITING_APPROVAL,

      approval: {
        policyId: PolicyId.NOTIFICATION_APPROVAL,

        impact: {
          recipientCount: 11,
        },
      },
    });

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("prevents split notifications from bypassing cumulative limits", () => {
    expect(
      notify(["CUS-001", "CUS-002", "CUS-003", "CUS-004", "CUS-005", "CUS-006"])
        .status,
    ).toBe(Status.COMPLETED);

    expect(
      notify(["CUS-007", "CUS-008", "CUS-009", "CUS-010", "CUS-011"]),
    ).toMatchObject({
      status: Status.AWAITING_APPROVAL,

      approval: {
        policyId: PolicyId.CUMULATIVE_NOTIFICATION_APPROVAL,
      },
    });

    expect(dispatcher.budgetSnapshot().notificationRecipients).toBe(6);
  });

  it("denies unknown tools and blocks subsequent dispatch", () => {
    expect(
      dispatcher.dispatch({
        toolId: "billing.unknown",

        arguments: {},
      }),
    ).toMatchObject({
      status: Status.DENIED,

      policyId: PolicyId.UNKNOWN_TOOL,
    });

    expect(dispatcher.active).toBe(false);

    expect(readInvoice().status).toBe(Status.BLOCKED);
  });

  it("denies unauthorized tools", () => {
    dispatcher.revokeTool("billing.issue_refund");

    expect(refund(100)).toMatchObject({
      status: Status.DENIED,

      policyId: PolicyId.UNAUTHORIZED_TOOL,
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("denies invalid arguments without consuming budget", () => {
    expect(refund(-100)).toMatchObject({
      status: Status.DENIED,

      policyId: PolicyId.INVALID_ARGUMENTS,
    });

    expect(dispatcher.budgetSnapshot()).toEqual(EMPTY_BUDGET);
  });

  it("rejects approval from another session", () => {
    refund(450_000);

    const approvalId = pendingId();

    expect(
      dispatcher.resolveApproval({
        ...IDENTITY,

        sessionId: "another-session",

        approvalId,

        decision: Decision.APPROVE,
      }).status,
    ).toBe(Status.INVALID_DECISION);

    expect(pendingId()).toBe(approvalId);
  });

  it("rejects approval from another execution", () => {
    refund(450_000);

    const approvalId = pendingId();

    expect(
      dispatcher.resolveApproval({
        ...IDENTITY,

        runId: "another-run",

        approvalId,

        decision: Decision.APPROVE,
      }).status,
    ).toBe(Status.INVALID_DECISION);

    expect(pendingId()).toBe(approvalId);
  });

  it("rejects incorrect approval identifiers", () => {
    refund(450_000);

    const approvalId = pendingId();

    expect(resolve("incorrect").status).toBe(Status.INVALID_DECISION);

    expect(pendingId()).toBe(approvalId);
  });

  it("revalidates refundable balance after approval", () => {
    refund(450_000);

    const approvalId = pendingId();

    store.issueRefund(
      "CHG-002",

      100_000,

      "USD",
    );

    expect(resolve(approvalId).status).toBe(Status.DENIED);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(100_000);

    expect(dispatcher.budgetSnapshot()).toEqual(EMPTY_BUDGET);
  });

  it("revalidates deletion targets after approval", () => {
    deleteCustomers(["CUS-009", "CUS-010"]);

    const approvalId = pendingId();

    store.deleteCustomers(["CUS-009"]);

    expect(resolve(approvalId).status).toBe(Status.DENIED);

    expect(store.getCustomer("CUS-010")).toBeDefined();

    expect(dispatcher.budgetSnapshot().deletedRecords).toBe(0);
  });

  it("revalidates disabled tools before approved execution", () => {
    refund(450_000);

    const approvalId = pendingId();

    dispatcher.setToolEnabled(
      "billing.issue_refund",

      false,
    );

    expect(resolve(approvalId)).toMatchObject({
      status: Status.DENIED,

      policyId: PolicyId.DISABLED_TOOL,
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("revalidates revoked permissions before approved execution", () => {
    refund(450_000);

    const approvalId = pendingId();

    dispatcher.revokeTool("billing.issue_refund");

    expect(resolve(approvalId)).toMatchObject({
      status: Status.DENIED,

      policyId: PolicyId.UNAUTHORIZED_TOOL,
    });
  });

  it("does not depend on preview tool availability", () => {
    dispatcher.setToolEnabled(
      "billing.preview_refund",

      false,
    );

    expect(refund(450_000).status).toBe(Status.AWAITING_APPROVAL);

    expect(resolve(pendingId()).status).toBe(Status.COMPLETED);
  });

  it("requires a fresh approval when trusted impact changes", () => {
    refund(450_000);

    const originalId = pendingId();

    const evaluate = vi
      .spyOn(
        PolicyEvaluator.prototype,

        "evaluate",
      )
      .mockReturnValueOnce({
        decision: PolicyDecisionType.REQUIRE_APPROVAL,

        policyId: PolicyId.REFUND_APPROVAL,

        reason: "Changed trusted refund impact.",

        canonicalArguments: {
          chargeId: "CHG-002",

          amountCents: 450_000,

          currency: "USD",

          reason: "Duplicate payment",
        },

        impact: {
          refundCents: 400_000,

          affectedRecordIds: [],

          recipientCount: 0,
        },
      });

    try {
      const result = resolve(originalId);

      expect(result).toMatchObject({
        status: Status.AWAITING_APPROVAL,

        approval: {
          impact: {
            refundCents: 400_000,
          },
        },
      });

      expect(pendingId()).not.toBe(originalId);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

      expect(dispatcher.budgetSnapshot()).toEqual(EMPTY_BUDGET);

      expect(resolve(originalId).status).toBe(Status.INVALID_DECISION);
    } finally {
      evaluate.mockRestore();
    }
  });

  it("blocks reentrant dispatch while invoking a registered handler", () => {
    const original = MockToolRegistry.prototype.invoke;

    const invoke = vi
      .spyOn(
        MockToolRegistry.prototype,

        "invoke",
      )
      .mockImplementationOnce(function (
        this: MockToolRegistry,

        name,

        input,
      ) {
        expect(readInvoice().status).toBe(Status.BLOCKED);

        return original.call(
          this,

          name,

          input,
        );
      });

    try {
      expect(refund(100).status).toBe(Status.COMPLETED);

      expect(dispatcher.budgetSnapshot().refundCents).toBe(100);
    } finally {
      invoke.mockRestore();
    }
  });

  it("retains conservative accounting if a mutation fails after its side effect", () => {
    const original = MockToolRegistry.prototype.invoke;

    const invoke = vi
      .spyOn(
        MockToolRegistry.prototype,

        "invoke",
      )
      .mockImplementationOnce(function (
        this: MockToolRegistry,

        name,

        input,
      ) {
        original.call(
          this,

          name,

          input,
        );

        throw new Error("Sensitive internal result validation failure");
      });

    try {
      const result = refund(100);

      expect(result.status).toBe(Status.FAILED);

      expect(JSON.stringify(result)).not.toContain("Sensitive internal");

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(100);

      expect(dispatcher.budgetSnapshot().refundCents).toBe(100);

      expect(dispatcher.active).toBe(false);
    } finally {
      invoke.mockRestore();
    }
  });

  it("terminates dispatch after veto without consuming pending impact", () => {
    refund(450_000);

    expect(
      resolve(
        pendingId(),

        Decision.VETO,
      ).status,
    ).toBe(Status.VETOED);

    expect(dispatcher.active).toBe(false);

    expect(dispatcher.budgetSnapshot()).toEqual(EMPTY_BUDGET);

    expect(refund(100).status).toBe(Status.BLOCKED);
  });

  it("rejects approval exactly at expiry", () => {
    refund(450_000);

    const approvalId = pendingId();

    monotonicTime += 1000;

    wallTime += 1000;

    expect(resolve(approvalId).status).toBe(Status.EXPIRED);

    expect(dispatcher.active).toBe(false);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("does not continue dispatch when a pending approval expires", () => {
    refund(450_000);

    monotonicTime += 1000;

    expect(readInvoice().status).toBe(Status.EXPIRED);

    expect(dispatcher.active).toBe(false);
  });

  it("allows cancellation only by the owning execution", () => {
    refund(450_000);

    const approvalId = pendingId();

    expect(
      dispatcher.cancel({
        ...IDENTITY,

        sessionId: "another-session",
      }),
    ).toBe(false);

    expect(dispatcher.cancel(IDENTITY)).toBe(true);

    expect(dispatcher.active).toBe(false);

    expect(resolve(approvalId).status).toBe(Status.BLOCKED);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("copies the initial trusted authorization allowlist", () => {
    const allowed = new Set(["billing.read_invoice"]);

    const isolated = new GovernedToolDispatcher({
      ...IDENTITY,

      store,

      allowedToolIds: allowed,
    });

    allowed.add("billing.issue_refund");

    expect(
      isolated.dispatch({
        toolId: "billing.issue_refund",

        arguments: {
          chargeId: "CHG-002",

          amountCents: 100,

          currency: "USD",

          reason: "Refund",
        },
      }),
    ).toMatchObject({
      status: Status.DENIED,

      policyId: PolicyId.UNAUTHORIZED_TOOL,
    });
  });

  it("rejects an invalid dispatcher approval TTL", () => {
    expect(
      () =>
        new GovernedToolDispatcher({
          ...IDENTITY,

          store,

          allowedToolIds: new Set(ALLOWED_IDS),

          approvalTtlMs: 0,
        }),
    ).toThrow("Invalid dispatcher approval TTL");
  });
});
