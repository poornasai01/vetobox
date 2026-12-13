# VetoBox MCP Client Contract

Version: 0.1.0

## 1. Transport

VetoBox exposes a stateful MCP Streamable HTTP
endpoint at `/mcp`.

The server uses the official MCP TypeScript SDK.

Supported HTTP methods:

- POST: initialization and protocol messages.
- GET: server-to-client streaming.
- DELETE: protocol session termination.

Clients must supply their agent bearer credential
on every HTTP request.

Clients must preserve the MCP session identifier
returned by initialization.

The transport session identifier is not an
authentication credential.

## 2. Pairing and authentication

Native Claude OAuth is also supported through the predefined client authorization flow. See [the native authorization contract](native-mcp-authorization-contract.md). The pairing procedure below applies to independent SDK clients.

1. A human operator creates a browser session
   through POST /api/session with an empty JSON
   object.

2. The operator generates a pairing secret through
   POST /api/session/pairing with an empty JSON
   object and the browser session cookie.

3. The agent exchanges the secret through
   POST /api/session/redeem.

   Request:

   {
     "pairingSecret": "<single-use-secret>"
   }

4. The response contains accessToken, tokenType,
   and expiresAt.

5. The agent connects to /mcp using the header:

   Authorization: Bearer <accessToken>

Pairing secrets expire after five minutes or when
the parent browser session expires, whichever
occurs first.

Agent credentials expire after thirty minutes or
when the parent browser session expires, whichever
occurs first.

Browser credentials expire after eight hours.

Never place credentials in URLs, scripts,
logs, screenshots, or source control.

Credentials are intentionally process-local and
do not survive a server restart.

## 3. Public tools

The MCP server exposes exactly three public tools: discover_tools, execute_guarded_script and get_execution_status.

### discover_tools

Input:

- query: non-empty string, maximum 256 characters
  after trimming.
- limit: optional integer from 1 to 10.
  Defaults to 5.

Example:

{
  "query": "Find duplicate customer payments",
  "limit": 5
}

Output structuredContent contains returnedCount
and tools.

Each discovered tool provides its connector
identifier and relevant schema metadata.

Discovery does not execute a connector or
authorize a mutation.

### execute_guarded_script

Input:

- code: non-empty JavaScript string with a
  maximum UTF-8 size of 65,536 bytes.
- waitMs: optional integer from 0 to 5000.
  Defaults to 0.

Example:

{
  "code": "return { answer: 42 };",
  "waitMs": 0
}

Scripts run inside the governed QuickJS sandbox.

Connector invocations use:

await tools.call(toolId, arguments)

The script must return a JSON-compatible value.

Connector schemas must be obtained from discovery.

The server determines ownership and permissions.
Caller-supplied session identities, approval
overrides and policy bypasses are unsupported.

## 4. Immediate completion

A successful execution that does not require
human intervention can return:

{
  "runId": "<run-id>",
  "status": "COMPLETED",
  "terminal": true,
  "resultAvailable": true,
  "result": {
    "answer": 42
  },
  "followUpRequired": false
}

The MCP tool result contains structuredContent
and a JSON text representation of that content.

## 5. Pending approval

When execution requires human approval and
cannot finish within waitMs, the tool returns
a pending run reference.

Example:

{
  "runId": "<run-id>",
  "status": "AWAITING_APPROVAL",
  "terminal": false,
  "result": null,
  "resultAvailable": false,
  "pendingApproval": {
    "id": "<approval-id>",
    "toolId": "billing.issue_refund",
    "policyId": "policy.refund_approval",
    "refundCents": 450000,
    "affectedRecordCount": 0,
    "recipientCount": 0,
    "expiresAt": "<timestamp>"
  },
  "followUpRequired": true
}

This is not a successful completion.

The original sandbox remains suspended.
The pending mutation has not executed.

The client must not resubmit the script merely
because approval is pending. Resubmission creates
a new execution and may duplicate side effects.

A nonzero waitMs allows the original MCP request
to observe an operator decision for up to five
seconds.

The recommended client request timeout is at
least eight seconds for this bounded-wait flow.

The approval lifetime is independently bounded
to two minutes, subject to the overall execution
deadline of five minutes.

## 6. Operator follow-up

The following endpoints require the human
operator's browser credential:

- GET /api/runs/:runId
- GET /api/runs/:runId/events
- GET /api/runs/:runId/approvals
- GET /api/runs/:runId/audit
- POST /api/runs/:runId/cancel
- POST /api/runs/:runId/approvals/:approvalId

Approval and veto decisions use a JSON body:

{
  "decision": "APPROVE"
}

or:

{
  "decision": "VETO"
}

Cancellation uses an empty JSON object.

The operator cannot replace the bound arguments
of an existing approval.

The agent bearer credential cannot authorize
operator endpoints.

Run IDs and approval IDs are not credentials.

Use get_execution_status({runId}) to read an existing execution. Only the originating grant in the same guest can retrieve it. Poll sparingly (e.g. every 3–5 seconds); do not resubmit or use polling to approve. The operator alone makes approval decisions.

## 7. Result availability

Raw results are returned directly when available.

Completed agent results are cached in process memory for up to five minutes, at most 32 entries and 256 KiB per entry; oldest entries are evicted under pressure. The originating valid grant can retrieve them through status or a bounded approval wait. Expiry, eviction or restart can leave only safe durable metadata. No raw result is persisted.

Historical raw script results and approval
arguments are not persisted.

Clients must check resultAvailable rather than
assuming COMPLETED implies a raw result.

## 8. Cancellation, disconnection and expiry

An observed MCP cancellation or HTTP disconnect
during the bounded approval wait cancels the
associated suspended execution.

Once a pending reference has been returned
normally, the execution is independent of the
original HTTP request.

Terminating that MCP transport does not cancel
the already-returned pending reference.

The operator may explicitly cancel that run.

Expired approvals cannot authorize a mutation.

Approval expiry produces TIMED_OUT with
APPROVAL_EXPIRED, unless the overall execution
deadline has already been exceeded.

Cancellation and veto do not roll back mutations
committed earlier in the same script.

A network failure is not proof that no mutation
occurred. Inspect the owned run and audit history
before considering another execution.

## 9. Terminal states

Terminal execution statuses:

- COMPLETED
- VETOED
- DENIED
- FAILED
- CANCELLED
- TIMED_OUT

Nonterminal execution statuses:

- CREATED
- RUNNING
- AWAITING_APPROVAL

Terminal failures are represented by safe
execution error codes.

MCP validation and protocol errors may use
different error envelopes from execution
outcomes.

Do not interpret an HTTP 200 response alone
as evidence of execution success.

## 10. Resource and security boundaries

The MVP uses:

- Eight globally concurrent executions.
- Two concurrent executions per external session.
- Maximum 32 connector calls per execution.
- 32 MiB sandbox memory limit.
- One second of active sandbox execution time.
- 512 KiB HTTP JSON request limit.
- Sixty-four MCP transport sessions globally.
- Eight concurrent requests per MCP transport.
- Sixty-second standalone MCP GET stream lifetime.

Rate limits apply to incoming requests.

Browser state-changing requests require JSON
and are subject to trusted-origin protection.

Browser and agent credentials have different
privileges but share the same owner-scoped
execution and fixture data.

All enterprise connectors operate on simulated
data. No actual payments, customer deletions,
or emails are performed against external systems.

The deployment model is a single application
process with SQLite persistence.

## Operator active execution monitoring

`GET /api/runs/active` requires the guest browser credential and accepts no query parameters. It returns `{ runs, pendingApprovalCount }`, independent of paginated history. Runs carry the same snapshot and `latestEventId` contract as existing operator endpoints. `connectionId` is the originating grant ID for attributed external executions, otherwise null. `source` is `mcp` for attributed external executions or `operator_or_legacy` for unattributed records (including browser simulations and older records whose origin cannot be proven). The endpoint reconciles suspended-run expiry and never silently truncates active work; an invariant violation returns 503. Polling this endpoint does not submit scripts or authorize mutations. Per-run SSE remains the detailed event channel.

## Native OAuth authorization

When a canonical public origin is configured through VETOBOX_PUBLIC_ORIGIN, VetoBox exposes OAuth authorization endpoints.

- GET /.well-known/oauth-protected-resource/mcp
- GET /.well-known/oauth-authorization-server
- GET /authorize
- POST /token

The authorization flow uses predefined clients, authorization codes, PKCE S256, exact redirect validation and explicit guest consent.

Production requires HTTPS. Loopback HTTP is permitted for local development.

The original guest generates a temporary linking secret through the authenticated consent page at /api/oauth/consent.

The external authorization transaction must be linked to that guest before consent. Other guests cannot inspect or decide the bound transaction.

Authorization codes are single-use and expire after sixty seconds.

Agent access tokens expire after thirty minutes or when the parent guest expires, whichever occurs first.

Dynamic client registration and refresh tokens are not supported in this release.

Existing custom bearer pairing remains supported.

Claude is the primary native client target and hosted interoperability has been verified. Independent MCP SDK verification has also been completed. Native ChatGPT compatibility remains unverified.

## Individual AI connections

Each authorized agent grant has an independent connection ID and bounded lifetime.

A guest can maintain up to eight simultaneous agent grants, subject to global capacity.

Operator endpoints:

- GET /api/session/connections
- DELETE /api/session/connections/:connectionId

Revocation requires the owning browser credential. Send an empty JSON object with the DELETE request.

Connection metadata distinguishes authorization from MCP initialization and recent activity.

Client names are registered-client labels or self-reported identities, not cryptographically verified platform identities.

Revocation invalidates the individual grant, closes its transports and cancels its outstanding suspended executions. Other valid grants belonging to the same guest remain independent.

Expired and revoked grants cannot retrieve execution results or authorize continuation.

Previously committed effects are not rolled back.

## External execution lifecycle

The supported public MCP primitives are:

1. discover_tools
2. execute_guarded_script
3. get_execution_status

After receiving AWAITING_APPROVAL, retain the run ID. Poll get_execution_status sparingly rather than resubmitting the original script.

Only the originating valid agent grant may retrieve its execution outcome.

Human approval remains exclusive to the authenticated operator.

Completed raw results are temporary and may become unavailable after expiry, eviction or restart.

The operator discovers active executions through GET /api/runs/active and observes individual execution traces through the existing scoped SSE endpoint.

## Deployment verification boundary

Local authorization, transport, execution and security tests are required before closing Phase 06.

Hosted HTTPS verification completed on 13 December 2026: native Claude OAuth, discovery, refund approval and bulk notification veto; independent SDK pairing and all six refund, notification and deletion decision branches. ChatGPT native integration remains unverified.

VetoBox requires no internal LLM provider credentials. All enterprise tools in the guest environment are simulated.
