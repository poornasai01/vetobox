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

const EMAIL_CODE = `
  const records = await tools.call(
    "database.search_customers",
    { status: "inactive" }
  );

  const input = {
    customerIds: records.customers.map(
      customer => customer.id
    ),
    subject: "Account notification",
    message: "Please review your simulated account."
  };

  const draft = await tools.call(
    "email.draft_notification",
    input
  );

  const preview = await tools.call(
    "email.preview_notification",
    input
  );

  const notification = await tools.call(
    "email.send_bulk_notification",
    input
  );

  return { draft, preview, notification };
`;

const DELETE_CODE = `
  const records = await tools.call(
    "database.search_customers",
    { status: "inactive" }
  );

  const input = {
    customerIds: records.customers.map(
      customer => customer.id
    ),
    reason: "Remove inactive customer records"
  };

  const preview = await tools.call(
    "database.preview_delete",
    input
  );

  const deletion = await tools.call(
    "database.delete_records",
    input
  );

  return { preview, deletion };
`;

const client = new Client({
  name: "VetoBox Enterprise Demo Client",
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

  if (
    response.isError === true &&
    !response.structuredContent.terminal
  ) {
    throw new Error(
      `MCP operation failed: ${
        JSON.stringify(response.structuredContent)
      }`,
    );
  }

  return response.structuredContent;
}

async function countCustomers(status = "all") {
  const outcome = await callTool(
    "execute_guarded_script",
    {
      code: `
        const records = await tools.call(
          "database.search_customers",
          { status: ${JSON.stringify(status)} }
        );

        return { count: records.totalMatches };
      `,
      waitMs: 0,
    },
  );

  assert.equal(outcome.status, "COMPLETED");
  assert.equal(outcome.resultAvailable, true);

  return outcome.result.count;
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
  }

  throw new Error("Execution outcome not received.");
}

async function runScenario({
  label,
  code,
  toolId,
  impactField,
  decision,
}) {
  console.log(`\n=== ${label} ===`);

  await terminal.question(
    `Press Enter to start the ${decision} demonstration.`,
  );

  const pending = await callTool(
    "execute_guarded_script",
    {
      code,
      waitMs: 0,
    },
  );

  assert.equal(
    pending.status,
    "AWAITING_APPROVAL",
  );

  assert.equal(
    pending.pendingApproval.toolId,
    toolId,
  );

  assert.equal(
    pending.pendingApproval[impactField],
    12,
  );

  console.log(JSON.stringify(pending, null, 2));

  console.log(
    `\nOpen VetoBox and ${decision} the operation.`,
  );

  const result = await waitForOutcome(
    pending.runId,
  );

  const expected =
    decision === "VETO" ? "VETOED" : "COMPLETED";

  assert.equal(result.status, expected);

  console.log(JSON.stringify(result, null, 2));

  if (decision === "VETO") {
    assert.equal(result.resultAvailable, false);
    assert.equal(result.error.code, "HUMAN_VETO");
  } else {
    assert.equal(result.resultAvailable, true);

    const repeated = await callTool(
      "get_execution_status",
      { runId: result.runId },
    );

    assert.deepEqual(
      repeated.result,
      result.result,
    );

    console.log(
      "PASS: Repeated result retrieval is consistent.",
    );
  }

  console.log(`PASS: ${label}`);

  return result;
}

try {
  console.log("=== VETOBOX ENTERPRISE MCP DEMO ===");
  console.log("All enterprise operations are simulated.");

  const secret = await terminal.question(
    "Enter the single-use pairing secret: ",
  );

  assert.match(
    secret.trim(),
    /^[A-Za-z0-9_-]{43}$/,
  );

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

  assert.equal(response.status, 200);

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

  console.log("PASS: MCP client initialized.");

  assert.equal(await countCustomers(), 20);
  assert.equal(await countCustomers("inactive"), 12);

  console.log(
    "PASS: Fresh fixture — 20 customers, 12 inactive.",
  );

  // Email: veto first, then approve.

  const emailScenario = {
    code: EMAIL_CODE,
    toolId: "email.send_bulk_notification",
    impactField: "recipientCount",
  };

  await runScenario({
    ...emailScenario,
    label: "Bulk notification veto",
    decision: "VETO",
  });

  const emailApproved = await runScenario({
    ...emailScenario,
    label: "Bulk notification approval",
    decision: "APPROVE",
  });

  assert.equal(
    emailApproved.result.notification.recipientCount,
    12,
  );

  assert.equal(
    emailApproved.result.notification.status,
    "sent",
  );

  assert.equal(
    emailApproved.result.notification.simulated,
    true,
  );

  console.log(
    "PASS: Simulated delivery to 12 recipients.",
  );

  // Database: veto first, then approve.

  const databaseScenario = {
    code: DELETE_CODE,
    toolId: "database.delete_records",
    impactField: "affectedRecordCount",
  };

  await runScenario({
    ...databaseScenario,
    label: "Database cleanup veto",
    decision: "VETO",
  });

  assert.equal(await countCustomers(), 20);
  assert.equal(await countCustomers("inactive"), 12);

  console.log(
    "PASS: Veto preserved all 20 customer records.",
  );

  const deletionApproved = await runScenario({
    ...databaseScenario,
    label: "Database cleanup approval",
    decision: "APPROVE",
  });

  assert.equal(
    deletionApproved.result.deletion.affectedCount,
    12,
  );

  assert.equal(
    deletionApproved.result.deletion.status,
    "deleted",
  );

  assert.equal(
    deletionApproved.result.deletion.simulated,
    true,
  );

  assert.equal(await countCustomers(), 8);
  assert.equal(await countCustomers("inactive"), 0);
  assert.equal(await countCustomers("active"), 8);

  console.log(
    "PASS: Exactly 12 inactive customers removed.",
  );

  console.log(
    "PASS: All 8 active customers preserved.",
  );

  console.log(
    "\n=== EXTERNAL ENTERPRISE MCP DEMO PASSED ===",
  );
} catch (error) {
  console.error(
    "\nDEMO FAILED:",
    error instanceof Error
      ? error.message
      : "Unknown error",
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