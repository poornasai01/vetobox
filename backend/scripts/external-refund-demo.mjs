import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const BASE_URL =
  process.env.VETOBOX_BASE_URL ??
  "http://localhost:3000";

const terminal = createInterface({
  input: process.stdin,
  output: process.stdout,
});

const REFUND_CODE = `
  const marker = "original-external-vm";

  const refund = await tools.call(
    "billing.issue_refund",
    {
      chargeId: "CHG-002",
      amountCents: 450000,
      currency: "USD",
      reason: "Duplicate payment"
    }
  );

  return {
    marker,
    refund
  };
`;

const client = new Client({
  name: "VetoBox Independent Demo Client",
  version: "1.0.0",
});

let transport;

async function callTool(name, args) {
  const response = await client.callTool({
    name,
    arguments: args,
  });

  assert.ok(
    response.structuredContent,
    `Missing structured response from ${name}`,
  );

  return response.structuredContent;
}

async function waitForOutcome(runId) {
  const deadline = Date.now() + 150_000;

  while (Date.now() < deadline) {
    await delay(4000);

    const result = await callTool(
      "get_execution_status",
      { runId },
    );

    assert.equal(result.runId, runId);

    console.log("Execution status:", result.status);

    if (result.terminal === true) {
      return result;
    }

    assert.ok(
      result.status,
      "Invalid execution status response",
    );
  }

  throw new Error("Execution outcome not received.");
}

async function runRefund(expectedStatus) {
  const pending = await callTool(
    "execute_guarded_script",
    {
      code: REFUND_CODE,
      waitMs: 0,
    },
  );

  assert.equal(pending.status, "AWAITING_APPROVAL");
  assert.equal(pending.terminal, false);
  assert.equal(pending.resultAvailable, false);

  assert.equal(
    pending.pendingApproval.toolId,
    "billing.issue_refund",
  );

  assert.equal(
    pending.pendingApproval.refundCents,
    450000,
  );

  console.log("\nApproval requested:");
  console.log(JSON.stringify(pending, null, 2));

  console.log(
    `\nOpen VetoBox and ${
      expectedStatus === "VETOED" ? "VETO" : "APPROVE"
    } the refund.`,
  );

  const result = await waitForOutcome(pending.runId);

  assert.equal(result.status, expectedStatus);

  console.log("\nFinal execution outcome:");
  console.log(JSON.stringify(result, null, 2));

  return result;
}

try {
  console.log("=== VETOBOX EXTERNAL MCP DEMO ===");
  console.log("All enterprise operations are simulated.");

  const secret = await terminal.question(
    "\nEnter the single-use pairing secret: ",
  );

  assert.match(secret.trim(), /^[A-Za-z0-9_-]{43}$/);

  const response = await fetch(
    `${BASE_URL}/api/session/redeem`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        pairingSecret: secret.trim(),
      }),
      redirect: "error",
    },
  );

  assert.equal(
    response.status,
    200,
    "Pairing redemption failed.",
  );

  const credential = await response.json();

  transport = new StreamableHTTPClientTransport(
    new URL(`${BASE_URL}/mcp`),
    {
      requestInit: {
        headers: {
          Authorization: `Bearer ${credential.accessToken}`,
        },
      },
    },
  );

  await client.connect(transport);

  console.log("\nPASS: MCP client initialized.");

  const listing = await client.listTools();

  const names = listing.tools.map((tool) => tool.name);

  for (const name of [
    "discover_tools",
    "execute_guarded_script",
    "get_execution_status",
  ]) {
    assert.ok(names.includes(name));
  }

  console.log("Available MCP primitives:", names);

  const discovery = await callTool(
    "discover_tools",
    {
      query: "Find and refund duplicate payments",
      limit: 10,
    },
  );

  assert.ok(
    discovery.tools.some(
      (tool) => tool.id === "billing.issue_refund",
    ),
  );

  console.log("PASS: Refund connector discovered.");

  await terminal.question(
    "\nPress Enter to start the VETO demonstration.",
  );

  const vetoed = await runRefund("VETOED");

  assert.equal(vetoed.resultAvailable, false);

  console.log("\nPASS: Human veto observed.");

  await terminal.question(
    "\nPress Enter to start the APPROVAL demonstration.",
  );

  const completed = await runRefund("COMPLETED");

  assert.equal(completed.resultAvailable, true);

  assert.equal(
    completed.result.marker,
    "original-external-vm",
  );

  console.log(
    "PASS: Result returned from the original execution.",
  );

  const repeated = await callTool(
    "get_execution_status",
    { runId: completed.runId },
  );

  assert.equal(repeated.status, "COMPLETED");
  assert.equal(repeated.resultAvailable, true);
  assert.deepEqual(repeated.result, completed.result);

  console.log("PASS: Repeated result retrieval is consistent.");

  console.log("\n=== EXTERNAL MCP REFUND DEMO PASSED ===");
} catch (error) {
  console.error(
    "\nDEMO FAILED:",
    error instanceof Error ? error.message : "Unknown error",
  );

  process.exitCode = 1;
} finally {
  terminal.close();

  try {
    if (transport?.sessionId) {
      await transport.terminateSession();
    }
  } finally {
    await client.close();
  }
}