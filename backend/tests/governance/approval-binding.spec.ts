import { beforeEach, describe, expect, it } from "vitest";

import {
  ApprovalBinding,
  type ApprovalClock,
} from "../../src/governance/approval-binding.js";

import {
  ApprovalDecision as Decision,
  ApprovalStatus as Status,
} from "../../src/governance/approval.types.js";

import {
  PolicyDecisionType,
  PolicyId,
  type ApprovalPolicyDecision,
} from "../../src/governance/policy.types.js";

import { EXECUTION_LIMITS } from "../../src/execution/execution-limits.js";

const IDENTITY = {
  sessionId: "approval-session",

  runId: "approval-run",
};

const TOOL_ID = "billing.issue_refund";

function createDecision(): ApprovalPolicyDecision {
  return {
    decision: PolicyDecisionType.REQUIRE_APPROVAL,

    policyId: PolicyId.REFUND_APPROVAL,

    reason: "The refund exceeds the approval threshold.",

    canonicalArguments: {
      chargeId: "CHG-002",

      amountCents: 450_000,

      currency: "USD",

      reason: "Duplicate payment",
    },

    impact: {
      refundCents: 450_000,

      affectedRecordIds: [],

      recipientCount: 0,
    },
  };
}

describe("Immutable approval binding", () => {
  let wallTime: number;

  let monotonicTime: number;

  let clock: ApprovalClock;

  beforeEach(() => {
    wallTime = Date.parse("2026-12-12T04:30:00.000Z");

    monotonicTime = 1000;

    clock = {
      now: () => wallTime,

      monotonicNow: () => monotonicTime,
    };
  });

  function createBinding(
    decision = createDecision(),

    ttlMs = 1000,
  ) {
    return new ApprovalBinding(
      IDENTITY,

      TOOL_ID,

      decision,

      ttlMs,

      clock,
    );
  }

  function advance(ms: number) {
    wallTime += ms;

    monotonicTime += ms;
  }

  function resolve(
    binding: ApprovalBinding,

    decision: Decision = Decision.APPROVE,
  ) {
    return binding.resolve({
      ...IDENTITY,

      approvalId: binding.snapshot().id,

      decision,
    });
  }

  it("creates a pending approval with complete governance metadata", () => {
    const binding = createBinding();

    expect(binding.snapshot()).toMatchObject({
      ...IDENTITY,

      toolId: TOOL_ID,

      arguments: {
        chargeId: "CHG-002",

        amountCents: 450_000,

        currency: "USD",

        reason: "Duplicate payment",
      },

      policyId: PolicyId.REFUND_APPROVAL,

      reason: "The refund exceeds the approval threshold.",

      impact: {
        refundCents: 450_000,

        affectedRecordIds: [],

        recipientCount: 0,
      },

      status: Status.PENDING,

      requestedAt: "2026-12-12T04:30:00.000Z",

      expiresAt: "2026-12-12T04:30:01.000Z",

      resolvedAt: null,
    });
  });

  it("assigns a unique approval identifier", () => {
    const first = createBinding();

    const second = createBinding();

    expect(first.snapshot().id).not.toBe(second.snapshot().id);
  });

  it("binds approval to its session and execution", () => {
    const binding = createBinding();

    expect(binding.belongsTo(IDENTITY)).toBe(true);

    expect(
      binding.belongsTo({
        ...IDENTITY,

        sessionId: "another-session",
      }),
    ).toBe(false);

    expect(
      binding.belongsTo({
        ...IDENTITY,

        runId: "another-run",
      }),
    ).toBe(false);
  });

  it("rejects invalid session identity", () => {
    expect(
      () =>
        new ApprovalBinding(
          {
            ...IDENTITY,

            sessionId: "",
          },

          TOOL_ID,

          createDecision(),

          1000,

          clock,
        ),
    ).toThrow("Invalid approval identity");
  });

  it("rejects invalid execution identity", () => {
    expect(
      () =>
        new ApprovalBinding(
          {
            ...IDENTITY,

            runId: "",
          },

          TOOL_ID,

          createDecision(),

          1000,

          clock,
        ),
    ).toThrow("Invalid approval identity");
  });

  it("rejects malformed tool identifiers", () => {
    expect(
      () =>
        new ApprovalBinding(
          IDENTITY,

          "invalid-tool",

          createDecision(),

          1000,

          clock,
        ),
    ).toThrow("Invalid approval tool identifier");
  });

  it.each([0, -1, 1.5, Infinity, EXECUTION_LIMITS.approvalTimeoutMs + 1])(
    "rejects invalid approval TTL %s",

    (ttl) => {
      expect(() =>
        createBinding(
          createDecision(),

          ttl,
        ),
      ).toThrow("Invalid approval expiry");
    },
  );

  it("protects canonical arguments from source object changes", () => {
    const decision = createDecision();

    const binding = createBinding(decision);

    Object.assign(
      decision.canonicalArguments!,

      {
        amountCents: 1,
      },
    );

    expect(binding.snapshot().arguments).toMatchObject({
      amountCents: 450_000,
    });
  });

  it("deeply freezes nested approval arguments", () => {
    const binding = createBinding({
      ...createDecision(),

      canonicalArguments: {
        customerIds: ["CUS-009", "CUS-010"],

        nested: {
          value: {
            enabled: true,
          },
        },
      },
    });

    const snapshot = binding.snapshot();

    const args = snapshot.arguments as {
      readonly customerIds: readonly string[];

      readonly nested: {
        readonly value: {
          readonly enabled: boolean;
        };
      };
    };

    expect(Object.isFrozen(snapshot)).toBe(true);

    expect(Object.isFrozen(args)).toBe(true);

    expect(Object.isFrozen(args.customerIds)).toBe(true);

    expect(Object.isFrozen(args.nested)).toBe(true);

    expect(Object.isFrozen(args.nested.value)).toBe(true);

    expect(() =>
      Object.assign(args.nested.value, {
        enabled: false,
      }),
    ).toThrow();
  });

  it("protects impact from source object changes", () => {
    const affectedRecordIds = ["CUS-009"];

    const binding = createBinding({
      ...createDecision(),

      impact: {
        refundCents: 0,

        affectedRecordIds,

        recipientCount: 0,
      },
    });

    affectedRecordIds.push("CUS-010");

    expect(binding.snapshot().impact.affectedRecordIds).toEqual(["CUS-009"]);
  });

  it("deeply freezes trusted impact", () => {
    const binding = createBinding();

    const snapshot = binding.snapshot();

    expect(Object.isFrozen(snapshot.impact)).toBe(true);

    expect(Object.isFrozen(snapshot.impact.affectedRecordIds)).toBe(true);
  });

  it("rejects duplicate affected record identifiers", () => {
    expect(() =>
      createBinding({
        ...createDecision(),

        impact: {
          refundCents: 0,

          affectedRecordIds: ["CUS-009", "CUS-009"],

          recipientCount: 0,
        },
      }),
    ).toThrow("Invalid approval impact");
  });

  it("rejects invalid monetary impact", () => {
    expect(() =>
      createBinding({
        ...createDecision(),

        impact: {
          refundCents: -100,

          affectedRecordIds: [],

          recipientCount: 0,
        },
      }),
    ).toThrow();
  });

  it("rejects mismatched approval identifiers", () => {
    const binding = createBinding();

    expect(
      binding.resolve({
        ...IDENTITY,

        approvalId: "incorrect-approval",

        decision: Decision.APPROVE,
      }),
    ).toBeNull();

    expect(binding.snapshot().status).toBe(Status.PENDING);
  });

  it("rejects cross-session approval attempts", () => {
    const binding = createBinding();

    expect(
      binding.resolve({
        ...IDENTITY,

        sessionId: "another-session",

        approvalId: binding.snapshot().id,

        decision: Decision.APPROVE,
      }),
    ).toBeNull();

    expect(binding.snapshot().status).toBe(Status.PENDING);
  });

  it("rejects cross-execution approval attempts", () => {
    const binding = createBinding();

    expect(
      binding.resolve({
        ...IDENTITY,

        runId: "another-run",

        approvalId: binding.snapshot().id,

        decision: Decision.APPROVE,
      }),
    ).toBeNull();

    expect(binding.snapshot().status).toBe(Status.PENDING);
  });

  it("returns the exact bound invocation after approval", () => {
    const binding = createBinding();

    advance(250);

    const result = resolve(binding);

    expect(result).toMatchObject({
      status: Status.APPROVED,

      approval: {
        status: Status.APPROVED,

        resolvedAt: "2026-12-12T04:30:00.250Z",
      },

      invocation: {
        ...IDENTITY,

        approvalId: binding.snapshot().id,

        toolId: TOOL_ID,

        canonicalArguments: createDecision().canonicalArguments,

        policyId: PolicyId.REFUND_APPROVAL,

        impact: createDecision().impact,
      },
    });
  });

  it("consumes approval before returning authorization", () => {
    const binding = createBinding();

    const result = resolve(binding);

    expect(result?.status).toBe(Status.APPROVED);

    expect(binding.snapshot().status).toBe(Status.APPROVED);
  });

  it("rejects replayed approvals", () => {
    const binding = createBinding();

    expect(resolve(binding)?.status).toBe(Status.APPROVED);

    expect(resolve(binding)).toBeNull();

    expect(binding.snapshot().status).toBe(Status.APPROVED);
  });

  it("does not allow veto after approval", () => {
    const binding = createBinding();

    resolve(binding);

    expect(
      resolve(
        binding,

        Decision.VETO,
      ),
    ).toBeNull();
  });

  it("returns no authorized invocation after veto", () => {
    const binding = createBinding();

    const result = resolve(
      binding,

      Decision.VETO,
    );

    expect(result).toMatchObject({
      status: Status.VETOED,

      approval: {
        status: Status.VETOED,
      },
    });

    expect(result).not.toHaveProperty("invocation");
  });

  it("does not allow approval after veto", () => {
    const binding = createBinding();

    resolve(
      binding,

      Decision.VETO,
    );

    expect(resolve(binding)).toBeNull();

    expect(binding.snapshot().status).toBe(Status.VETOED);
  });

  it("allows approval immediately before expiry", () => {
    const binding = createBinding();

    advance(999);

    expect(resolve(binding)?.status).toBe(Status.APPROVED);
  });

  it("rejects approval exactly at expiry", () => {
    const binding = createBinding();

    advance(1000);

    expect(resolve(binding)).toBeNull();

    expect(binding.snapshot().status).toBe(Status.EXPIRED);
  });

  it("does not extend approval expiry when wall time moves backwards", () => {
    const binding = createBinding();

    wallTime -= 60_000;

    monotonicTime += 1000;

    expect(resolve(binding)).toBeNull();

    expect(binding.snapshot().status).toBe(Status.EXPIRED);
  });

  it("does not prematurely expire approval when wall time moves forward", () => {
    const binding = createBinding();

    wallTime += 60_000;

    expect(binding.snapshot().status).toBe(Status.PENDING);
  });

  it("expires a pending approval without a decision", () => {
    const binding = createBinding();

    advance(1001);

    expect(binding.expireIfNecessary()).toBe(true);

    expect(binding.snapshot().status).toBe(Status.EXPIRED);

    expect(binding.expireIfNecessary()).toBe(false);
  });

  it("allows cancellation by the owning execution", () => {
    const binding = createBinding();

    expect(binding.cancel(IDENTITY)).toBe(true);

    expect(binding.snapshot().status).toBe(Status.CANCELLED);

    expect(resolve(binding)).toBeNull();
  });

  it("rejects cancellation from another session", () => {
    const binding = createBinding();

    expect(
      binding.cancel({
        ...IDENTITY,

        sessionId: "another-session",
      }),
    ).toBe(false);

    expect(binding.snapshot().status).toBe(Status.PENDING);
  });

  it("does not allow repeated cancellation", () => {
    const binding = createBinding();

    expect(binding.cancel(IDENTITY)).toBe(true);

    expect(binding.cancel(IDENTITY)).toBe(false);
  });

  it("does not cancel an already approved request", () => {
    const binding = createBinding();

    resolve(binding);

    expect(binding.cancel(IDENTITY)).toBe(false);

    expect(binding.snapshot().status).toBe(Status.APPROVED);
  });

  it("does not expire an already approved request", () => {
    const binding = createBinding();

    resolve(binding);

    advance(2000);

    expect(binding.expireIfNecessary()).toBe(false);

    expect(binding.snapshot().status).toBe(Status.APPROVED);
  });

  it("returns invocation arguments independently of the immutable approval snapshot", () => {
    const binding = createBinding();

    const result = resolve(binding);

    if (!result || result.status !== Status.APPROVED) {
      throw new Error("Expected approved invocation");
    }

    Object.assign(
      result.invocation.canonicalArguments!,

      {
        amountCents: 1,
      },
    );

    expect(binding.snapshot().arguments).toMatchObject({
      amountCents: 450_000,
    });

    expect(resolve(binding)).toBeNull();
  });

  it("provides a JSON-serializable approval snapshot", () => {
    const binding = createBinding();

    const snapshot = binding.snapshot();

    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });
});
