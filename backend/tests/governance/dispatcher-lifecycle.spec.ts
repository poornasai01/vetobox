import { beforeEach, describe, expect, it, vi } from "vitest";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { GovernedToolDispatcher } from "../../src/governance/governed-tool-dispatcher.js";

import {
  DispatcherLifecycle as Lifecycle,
  DispatchStatus as Status,
} from "../../src/governance/dispatch.types.js";

import {
  ApprovalDecision as Decision,
  ApprovalStatus,
} from "../../src/governance/approval.types.js";

import { PolicyEvaluator } from "../../src/governance/policy-evaluator.js";

import type { ApprovalClock } from "../../src/governance/approval-binding.js";

import { EXECUTION_LIMITS } from "../../src/execution/execution-limits.js";

const IDENTITY = {
  sessionId: "lifecycle-session",

  runId: "lifecycle-run",
};

const ALLOWED_TOOLS = new Set([
  "billing.read_invoice",

  "billing.issue_refund",

  "database.delete_records",

  "email.send_bulk_notification",
]);

describe("Governed dispatcher lifecycle enforcement", () => {
  let store: EnterpriseFixtureStore;

  let dispatcher: GovernedToolDispatcher;

  let wallTime: number;

  let monotonicTime: number;

  let clock: ApprovalClock;

  beforeEach(() => {
    store = new EnterpriseFixtureStore();

    wallTime = Date.parse("2026-12-12T05:00:00.000Z");

    monotonicTime = 1000;

    clock = {
      now: () => wallTime,

      monotonicNow: () => monotonicTime,
    };

    dispatcher = createDispatcher();
  });

  function createDispatcher(
    wallTimeMs = 5000,

    approvalTtlMs = 1000,
  ) {
    return new GovernedToolDispatcher({
      ...IDENTITY,

      store,

      allowedToolIds: ALLOWED_TOOLS,

      wallTimeMs,

      approvalTtlMs,

      clock,
    });
  }

  function advance(ms: number) {
    wallTime += ms;

    monotonicTime += ms;
  }

  function refund(amountCents = 450_000) {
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

  function readInvoice() {
    return dispatcher.dispatch({
      toolId: "billing.read_invoice",

      arguments: {
        invoiceId: "INV-001",
      },
    });
  }

  function pendingId(): string {
    const approval = dispatcher.pendingApproval;

    if (!approval) {
      throw new Error("Expected a pending approval");
    }

    return approval.id;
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

  it("starts in an active lifecycle state", () => {
    expect(dispatcher.lifecycleSnapshot()).toEqual({
      ...IDENTITY,

      state: Lifecycle.ACTIVE,

      terminalApproval: null,
    });
  });

  it("returns an immutable lifecycle snapshot", () => {
    expect(Object.isFrozen(dispatcher.lifecycleSnapshot())).toBe(true);
  });

  it("retains terminal approval metadata after veto", () => {
    refund();

    const approvalId = pendingId();

    expect(
      resolve(
        approvalId,

        Decision.VETO,
      ).status,
    ).toBe(Status.VETOED);

    expect(dispatcher.lifecycleSnapshot()).toMatchObject({
      state: Lifecycle.VETOED,

      terminalApproval: {
        id: approvalId,

        status: ApprovalStatus.VETOED,
      },
    });
  });

  it("prevents dispatch and approval after veto", () => {
    refund();

    const approvalId = pendingId();

    resolve(
      approvalId,

      Decision.VETO,
    );

    expect(refund(100).status).toBe(Status.BLOCKED);

    expect(readInvoice().status).toBe(Status.BLOCKED);

    expect(resolve(approvalId).status).toBe(Status.BLOCKED);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("retains cancelled approval metadata", () => {
    refund();

    const approvalId = pendingId();

    expect(dispatcher.cancel(IDENTITY)).toBe(true);

    expect(dispatcher.lifecycleSnapshot()).toMatchObject({
      state: Lifecycle.CANCELLED,

      terminalApproval: {
        id: approvalId,

        status: ApprovalStatus.CANCELLED,
      },
    });
  });

  it("supports cancellation without a pending approval", () => {
    expect(dispatcher.cancel(IDENTITY)).toBe(true);

    expect(dispatcher.lifecycleSnapshot()).toMatchObject({
      state: Lifecycle.CANCELLED,

      terminalApproval: null,
    });

    expect(readInvoice().status).toBe(Status.BLOCKED);
  });

  it("rejects cancellation from another execution", () => {
    refund();

    const approvalId = pendingId();

    expect(
      dispatcher.cancel({
        ...IDENTITY,

        runId: "another-run",
      }),
    ).toBe(false);

    expect(pendingId()).toBe(approvalId);
  });

  it("does not reopen a cancelled dispatcher", () => {
    dispatcher.cancel(IDENTITY);

    expect(dispatcher.cancel(IDENTITY)).toBe(false);

    expect(dispatcher.complete(IDENTITY)).toBe(false);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.CANCELLED);
  });

  it("explicitly expires pending approvals at the deadline", () => {
    refund();

    const approvalId = pendingId();

    advance(1000);

    expect(dispatcher.checkExpiry()).toBe(true);

    expect(dispatcher.lifecycleSnapshot()).toMatchObject({
      state: Lifecycle.EXPIRED,

      terminalApproval: {
        id: approvalId,

        status: ApprovalStatus.EXPIRED,
      },
    });

    expect(dispatcher.checkExpiry()).toBe(false);
  });

  it("preserves terminal expiry when observed through the pending getter", () => {
    refund();

    const approvalId = pendingId();

    advance(1000);

    expect(dispatcher.pendingApproval).toBeNull();

    expect(dispatcher.lifecycleSnapshot()).toMatchObject({
      state: Lifecycle.EXPIRED,

      terminalApproval: {
        id: approvalId,

        status: ApprovalStatus.EXPIRED,
      },
    });
  });

  it("prevents late approval after explicit expiry", () => {
    refund();

    const approvalId = pendingId();

    advance(1000);

    dispatcher.checkExpiry();

    expect(resolve(approvalId).status).toBe(Status.BLOCKED);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("does not replace an expired approval with cancellation", () => {
    refund();

    advance(1000);

    expect(dispatcher.cancel(IDENTITY)).toBe(false);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.EXPIRED);
  });

  it("does not expire before the approval deadline", () => {
    refund();

    advance(999);

    expect(dispatcher.checkExpiry()).toBe(false);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.ACTIVE);

    expect(resolve(pendingId()).status).toBe(Status.COMPLETED);
  });

  it("uses monotonic rather than wall-clock time", () => {
    refund();

    wallTime -= 60_000;

    monotonicTime += 1000;

    expect(dispatcher.checkExpiry()).toBe(true);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.EXPIRED);
  });

  it("reports remaining execution wall time", () => {
    expect(dispatcher.remainingWallTimeMs).toBe(5000);

    advance(750);

    expect(dispatcher.remainingWallTimeMs).toBe(4250);
  });

  it("terminates an idle dispatcher at its overall deadline", () => {
    advance(5000);

    expect(dispatcher.checkExpiry()).toBe(true);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.TIMED_OUT);

    expect(readInvoice().status).toBe(Status.BLOCKED);
  });

  it("does not execute a tool when the overall deadline has passed", () => {
    advance(5000);

    expect(refund(100).status).toBe(Status.FAILED);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.TIMED_OUT);

    expect(dispatcher.budgetSnapshot().refundCents).toBe(0);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("caps the approval window at the remaining execution time", () => {
    dispatcher = createDispatcher(500, 1000);

    const result = refund();

    expect(result.status).toBe(Status.AWAITING_APPROVAL);

    const pending = dispatcher.pendingApproval!;

    expect(
      Date.parse(pending.expiresAt) - Date.parse(pending.requestedAt),
    ).toBe(500);
  });

  it("blocks approval at the overall execution deadline", () => {
    dispatcher = createDispatcher(500, 1000);

    refund();

    const approvalId = pendingId();

    advance(500);

    expect(resolve(approvalId).status).toBe(Status.FAILED);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.TIMED_OUT);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("checks the execution deadline again after policy evaluation", () => {
    const original = PolicyEvaluator.prototype.evaluate;

    const spy = vi
      .spyOn(
        PolicyEvaluator.prototype,

        "evaluate",
      )
      .mockImplementationOnce(function (
        this: PolicyEvaluator,

        request,

        context,
      ) {
        const result = original.call(
          this,

          request,

          context,
        );

        advance(5000);

        return result;
      });

    try {
      expect(refund(100).status).toBe(Status.FAILED);

      expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.TIMED_OUT);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

      expect(dispatcher.budgetSnapshot().refundCents).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("checks the deadline again after approval revalidation", () => {
    refund();

    const approvalId = pendingId();

    const original = PolicyEvaluator.prototype.evaluate;

    const spy = vi
      .spyOn(
        PolicyEvaluator.prototype,

        "evaluate",
      )
      .mockImplementationOnce(function (
        this: PolicyEvaluator,

        request,

        context,
      ) {
        const result = original.call(
          this,

          request,

          context,
        );

        advance(5000);

        return result;
      });

    try {
      expect(resolve(approvalId).status).toBe(Status.FAILED);

      expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.TIMED_OUT);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("records policy denial as a terminal lifecycle state", () => {
    dispatcher.dispatch({
      toolId: "billing.unknown",

      arguments: {},
    });

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.DENIED);

    expect(dispatcher.complete(IDENTITY)).toBe(false);

    expect(dispatcher.cancel(IDENTITY)).toBe(false);
  });

  it("allows the owner to complete an execution without pending approval", () => {
    expect(readInvoice().status).toBe(Status.COMPLETED);

    expect(dispatcher.complete(IDENTITY)).toBe(true);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.COMPLETED);

    expect(dispatcher.active).toBe(false);

    expect(readInvoice().status).toBe(Status.BLOCKED);
  });

  it("does not allow completion with an unresolved approval", () => {
    refund();

    const approvalId = pendingId();

    expect(dispatcher.complete(IDENTITY)).toBe(false);

    expect(pendingId()).toBe(approvalId);
  });

  it("rejects completion from another session", () => {
    expect(
      dispatcher.complete({
        ...IDENTITY,

        sessionId: "another-session",
      }),
    ).toBe(false);

    expect(dispatcher.active).toBe(true);
  });

  it("prevents repeated completion or cancellation after completion", () => {
    expect(dispatcher.complete(IDENTITY)).toBe(true);

    expect(dispatcher.complete(IDENTITY)).toBe(false);

    expect(dispatcher.cancel(IDENTITY)).toBe(false);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.COMPLETED);
  });

  it("does not allow tool enablement changes after termination", () => {
    dispatcher.cancel(IDENTITY);

    expect(() =>
      dispatcher.setToolEnabled(
        "billing.read_invoice",

        true,
      ),
    ).toThrow("Dispatcher is unavailable");

    expect(() => dispatcher.revokeTool("billing.read_invoice")).toThrow(
      "Dispatcher is unavailable",
    );
  });

  it("retains previously executed impact after veto", () => {
    expect(refund(30_000).status).toBe(Status.COMPLETED);

    expect(refund(30_000).status).toBe(Status.AWAITING_APPROVAL);

    resolve(
      pendingId(),

      Decision.VETO,
    );

    expect(dispatcher.budgetSnapshot().refundCents).toBe(30_000);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(30_000);

    expect(dispatcher.lifecycleSnapshot().state).toBe(Lifecycle.VETOED);
  });

  it.each([0, -1, 1.5, Infinity, EXECUTION_LIMITS.wallTimeMs + 1])(
    "rejects invalid overall execution time %s",

    (wallTimeMs) => {
      expect(() => createDispatcher(wallTimeMs)).toThrow(
        "Invalid dispatcher wall time",
      );
    },
  );
});
