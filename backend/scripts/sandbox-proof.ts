import assert from "node:assert/strict";

import { ExecutionEngine } from "../src/execution/execution-engine.js";

import {
  ExecutionStatus as Status,
  type ExecutionSnapshot,
} from "../src/execution/execution.types.js";

import { MockToolRegistry } from "../src/tools/mock-tool-registry.js";

const SESSION_ID = "sandbox-proof";

const SCRIPT = `
  const invoice = await tools.call(
    "billing.get_invoice",
    { invoiceId: "INV-001" }
  );

  const originalAmount = invoice.amount;
  const marker = "original-vm";

  const refund = await tools.call(
    "billing.refund_invoice",
    {
      invoiceId: invoice.invoiceId,
      amount: originalAmount,
      reason: "Duplicate payment"
    }
  );

  const notification = await tools.call(
    "email.send_notification",
    {
      recipient: "customer001@example.com",
      subject: "Refund completed",
      message: "Refunded $" + refund.amount
    }
  );

  return {
    marker,
    originalAmount,
    refundedAmount: refund.amount,
    notificationStatus: notification.status
  };
`;

function printSnapshot(label: string, snapshot: ExecutionSnapshot): void {
  console.log(`\n--- ${label} ---`);

  console.log(JSON.stringify(snapshot, null, 2));
}

async function runProof(decision: "approve" | "veto"): Promise<void> {
  const registry = new MockToolRegistry();

  const calls: string[] = [];

  const originalInvoke = registry.invoke.bind(registry);

  registry.invoke = (name, input) => {
    calls.push(name);

    return originalInvoke(name, input);
  };

  const engine = new ExecutionEngine(() => registry);

  try {
    console.log(`\n=== ${decision.toUpperCase()} SCENARIO ===`);

    const suspended = await engine.execute({
      sessionId: SESSION_ID,
      code: SCRIPT,
    });

    printSnapshot("Refund approval requested", suspended);

    assert.equal(suspended.status, Status.AWAITING_APPROVAL);

    assert.deepEqual(calls, ["billing.get_invoice"]);

    const approval = suspended.pendingApproval;

    assert.ok(approval);

    assert.equal(approval.toolName, "billing.refund_invoice");

    if (decision === "veto") {
      const result = engine.veto(suspended.id, SESSION_ID, approval.id);

      assert.ok(result);

      printSnapshot("Human veto applied", result);

      assert.equal(result.status, Status.VETOED);

      assert.equal(result.id, suspended.id);

      assert.deepEqual(calls, ["billing.get_invoice"]);

      console.log("\nPASS: Refund and notification were blocked.");
    } else {
      const notification = engine.approve(
        suspended.id,
        SESSION_ID,
        approval.id,
      );

      assert.ok(notification);

      printSnapshot("Refund approved; notification pending", notification);

      assert.equal(notification.status, Status.AWAITING_APPROVAL);

      assert.equal(notification.id, suspended.id);

      assert.deepEqual(calls, [
        "billing.get_invoice",
        "billing.refund_invoice",
      ]);

      const notificationApproval = notification.pendingApproval;

      assert.ok(notificationApproval);

      assert.equal(notificationApproval.toolName, "email.send_notification");

      const completed = engine.approve(
        notification.id,
        SESSION_ID,
        notificationApproval.id,
      );

      assert.ok(completed);

      printSnapshot("Original execution completed", completed);

      assert.equal(completed.status, Status.COMPLETED);

      assert.equal(completed.id, suspended.id);

      assert.equal(completed.startedAt, suspended.startedAt);

      assert.deepEqual(completed.result, {
        marker: "original-vm",
        originalAmount: 4500,
        refundedAmount: 4500,
        notificationStatus: "sent",
      });

      assert.deepEqual(calls, [
        "billing.get_invoice",
        "billing.refund_invoice",
        "email.send_notification",
      ]);

      console.log("\nPASS: Original execution resumed successfully.");
    }

    assert.equal(engine.activeCount, 0);
    assert.equal(engine.suspendedCount, 0);

    console.log("Executed tools:", calls.join(" -> "));

    console.log("PASS: Runtime capacity released.");
  } finally {
    engine.dispose();
  }
}

await runProof("approve");
await runProof("veto");

console.log("\nVETOBOX SANDBOX TECHNICAL PROOF PASSED");
