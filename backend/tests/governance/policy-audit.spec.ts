import { describe, expect, it } from "vitest";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { GovernedToolDispatcher } from "../../src/governance/governed-tool-dispatcher.js";

import { ApprovalDecision } from "../../src/governance/approval.types.js";

import {
  PolicyDecisionType as Decision,
  PolicyId,
} from "../../src/governance/policy.types.js";

import { DispatchStatus as Status } from "../../src/governance/dispatch.types.js";

import { PolicyAudit } from "../../src/governance/policy-audit.js";

import { EXECUTION_LIMITS } from "../../src/execution/execution-limits.js";

const IDENTITY = {
  sessionId: "audit-session",

  runId: "audit-run",
};

function createDispatcher() {
  return new GovernedToolDispatcher({
    ...IDENTITY,

    store: new EnterpriseFixtureStore(),

    allowedToolIds: new Set([
      "billing.read_invoice",

      "billing.issue_refund",

      "database.delete_records",

      "email.send_bulk_notification",
    ]),
  });
}

function requestRefund(
  dispatcher: GovernedToolDispatcher,

  amountCents = 450_000,
) {
  return dispatcher.dispatch({
    toolId: "billing.issue_refund",

    arguments: {
      chargeId: "CHG-002",

      amountCents,

      currency: "USD",

      reason: "Confidential refund explanation",
    },
  });
}

describe("Sanitized policy audit records", () => {
  it("records an allowed scoped read", () => {
    const dispatcher = createDispatcher();

    dispatcher.dispatch({
      toolId: "billing.read_invoice",

      arguments: {
        invoiceId: "INV-001",
      },
    });

    expect(dispatcher.policyAuditSnapshot()).toMatchObject([
      {
        ...IDENTITY,

        sequence: 1,

        toolId: "billing.read_invoice",

        stage: "dispatch",

        decision: Decision.ALLOW,

        policyId: PolicyId.SCOPED_READ,

        refundCents: 0,

        affectedRecordCount: 0,

        recipientCount: 0,

        occurredAt: expect.any(String),
      },
    ]);
  });

  it("records an approval-required decision without its arguments", () => {
    const dispatcher = createDispatcher();

    expect(requestRefund(dispatcher).status).toBe(Status.AWAITING_APPROVAL);

    const records = dispatcher.policyAuditSnapshot();

    expect(records).toMatchObject([
      {
        decision: Decision.REQUIRE_APPROVAL,

        policyId: PolicyId.REFUND_APPROVAL,

        refundCents: 450_000,
      },
    ]);

    expect(records[0]).not.toHaveProperty("canonicalArguments");

    expect(records[0]).not.toHaveProperty("arguments");

    expect(JSON.stringify(records)).not.toContain(
      "Confidential refund explanation",
    );
  });

  it("records policy denials", () => {
    const dispatcher = createDispatcher();

    requestRefund(dispatcher, -100);

    expect(dispatcher.policyAuditSnapshot()).toMatchObject([
      {
        decision: Decision.DENY,

        policyId: PolicyId.INVALID_ARGUMENTS,

        refundCents: null,
      },
    ]);
  });

  it("records approval-time policy revalidation", () => {
    const dispatcher = createDispatcher();

    requestRefund(dispatcher);

    const approval = dispatcher.pendingApproval!;

    expect(
      dispatcher.resolveApproval({
        ...IDENTITY,

        approvalId: approval.id,

        decision: ApprovalDecision.APPROVE,
      }).status,
    ).toBe(Status.COMPLETED);

    expect(dispatcher.policyAuditSnapshot()).toMatchObject([
      {
        sequence: 1,

        stage: "dispatch",

        decision: Decision.REQUIRE_APPROVAL,
      },
      {
        sequence: 2,

        stage: "revalidation",

        decision: Decision.REQUIRE_APPROVAL,
      },
    ]);
  });

  it("does not record another evaluation for a replayed approval", () => {
    const dispatcher = createDispatcher();

    requestRefund(dispatcher);

    const approval = dispatcher.pendingApproval!;

    const input = {
      ...IDENTITY,

      approvalId: approval.id,

      decision: ApprovalDecision.APPROVE,
    };

    dispatcher.resolveApproval(input);

    dispatcher.resolveApproval(input);

    expect(dispatcher.policyAuditSnapshot()).toHaveLength(2);
  });

  it("records deletion counts without exposing customer identifiers", () => {
    const dispatcher = createDispatcher();

    dispatcher.dispatch({
      toolId: "database.delete_records",

      arguments: {
        customerIds: ["CUS-009", "CUS-010"],

        reason: "Remove inactive records",
      },
    });

    const records = dispatcher.policyAuditSnapshot();

    expect(records[0]?.affectedRecordCount).toBe(2);

    expect(JSON.stringify(records)).not.toContain("CUS-009");

    expect(JSON.stringify(records)).not.toContain("CUS-010");
  });

  it("does not expose notification message contents", () => {
    const dispatcher = createDispatcher();

    dispatcher.dispatch({
      toolId: "email.send_bulk_notification",

      arguments: {
        customerIds: ["CUS-001"],

        subject: "Confidential subject",

        message: "Confidential message",
      },
    });

    const records = dispatcher.policyAuditSnapshot();

    expect(records[0]?.recipientCount).toBe(1);

    expect(JSON.stringify(records)).not.toContain("Confidential");

    expect(JSON.stringify(records)).not.toContain("CUS-001");
  });

  it("sanitizes malformed tool identifiers", () => {
    const dispatcher = createDispatcher();

    dispatcher.dispatch({
      toolId: "invalid confidential value",

      arguments: {},
    });

    expect(dispatcher.policyAuditSnapshot()[0]?.toolId).toBe("[invalid-tool]");
  });

  it("returns immutable independent audit snapshots", () => {
    const dispatcher = createDispatcher();

    requestRefund(dispatcher, 100);

    const first = dispatcher.policyAuditSnapshot();

    requestRefund(dispatcher, 100);

    expect(first).toHaveLength(1);

    expect(Object.isFrozen(first)).toBe(true);

    expect(Object.isFrozen(first[0])).toBe(true);

    expect(dispatcher.policyAuditSnapshot()).toHaveLength(2);
  });

  it("bounds retained audit records", () => {
    const audit = new PolicyAudit(
      IDENTITY.sessionId,

      IDENTITY.runId,
    );

    const capacity = EXECUTION_LIMITS.maxToolCalls * 4;

    for (let index = 0; index < capacity + 5; index++) {
      audit.record(
        "billing.read_invoice",

        "dispatch",

        {
          decision: Decision.DENY,

          policyId: PolicyId.UNAUTHORIZED_TOOL,

          reason: "Confidential internal reason",

          canonicalArguments: null,

          impact: null,
        },
      );
    }

    const records = audit.snapshot();

    expect(records).toHaveLength(capacity);

    expect(records[0]?.sequence).toBe(6);

    expect(records.at(-1)?.sequence).toBe(capacity + 5);

    expect(JSON.stringify(records)).not.toContain(
      "Confidential internal reason",
    );
  });
});
