# VetoBox Native MCP Authorization Contract

Revision: 1.1 (release status update)
Task: P06-R01
Baseline: 0e942a7
Reviewed: 13 December 2026

## Product boundary

VetoBox is an AI-independent governance gateway. External AI clients provide reasoning and initiate execution. VetoBox provides authorized discovery, guarded JavaScript execution, policy enforcement, human approval and audit.

No internal LLM, LLM API credential, BYOK vault or provider billing system is required.

The current release uses guest-scoped simulated enterprise tools.

## Existing implementation

- MCP TypeScript SDK 1.32.2.
- Stateful Streamable HTTP endpoint at /mcp.
- Public discover_tools, execute_guarded_script and get_execution_status primitives.
- Browser sessions expire after eight hours.
- Single-use pairing secrets expire after five minutes.
- Agent credentials expire after thirty minutes.
- Credentials are process-local and stored as digests.
- Browser and agent authorization are separate.
- Existing custom pairing remains supported.

## Native client targets

P0: Claude remote MCP connector, subject to account eligibility and actual interoperability.

P0: Independent MCP SDK client for local protocol and security verification.

P1: ChatGPT custom MCP integration, subject to account permissions and actual interoperability.

Native cloud connectivity requires a publicly reachable HTTPS endpoint. Local independent client verification does not establish native platform compatibility.

Claude's documented predefined OAuth client callback:

https://claude.ai/api/mcp/auth_callback

ChatGPT callback URLs must be validated against the actual selected client configuration and official requirements.

## Authorization strategy

Use authorization code with PKCE S256 and explicit guest consent.

Initially support predefined registered clients. Do not accept arbitrary redirect destinations or fetch arbitrary client metadata URLs.

Preserve the existing independent-client bearer pairing mechanism.

Use SDK authorization facilities where compatible with the installed version. Verify actual SDK exports before implementation.

## Public configuration

VETOBOX_PUBLIC_ORIGIN defines the canonical service origin.

Production requires HTTPS. Loopback HTTP is permitted only for explicit local development.

Authorization URLs must not be derived from untrusted Host or forwarding headers.

The MCP resource audience is the canonical origin followed by /mcp.

## Endpoints

GET /.well-known/oauth-protected-resource/mcp

GET /.well-known/oauth-authorization-server

GET /authorize

GET and POST /api/oauth/consent

POST /api/oauth/link-secret

POST /api/oauth/inspect

POST /oauth/link

POST /oauth/complete

POST /token

POST, GET and DELETE /mcp

The existing /api/session pairing and redemption routes remain supported.

## Discovery metadata

Protected resource metadata identifies the exact MCP resource and its authorization server.

Authorization server metadata identifies the canonical issuer, authorization endpoint, token endpoint, supported authorization code grant, response type, client authentication method, scopes and S256 PKCE support.

Advertise only capabilities actually implemented and verified. Do not advertise refresh tokens or dynamic registration unless supported.

Unauthenticated MCP responses include the protected resource metadata location in the Bearer challenge.

## Guest authorization binding

Every authorization transaction must be bound to the intended guest owner.

Do not silently create or attach a different guest during an external redirect.

The existing operator cookie has Path=/api and SameSite=Strict. Authorization must account for these constraints.

Require explicit consent from the original authorized guest. Use a short-lived single-use linking flow when necessary.

Bind authorization codes to the client, exact redirect URI, resource, approved scope, guest owner and PKCE challenge.

## Credential and lifecycle rules

Authorization codes are single-use with a proposed maximum lifetime of sixty seconds.

Access tokens are opaque, random, scoped and bounded by the parent guest lifetime.

Retain the existing thirty-minute agent credential lifetime.

No refresh token initially. Expired access requires reconnection.

Reject invalid, expired, revoked or wrong-resource credentials.

Never expose bearer credentials in URLs, logs, audit history or connection metadata.

Agent credentials cannot authorize operator endpoints or human approval decisions.

Restart invalidates process-local authorization state.

## Existing execution contract

Preserve the current five-second maximum MCP wait and existing QuickJS governance pipeline.

Pending execution is not successful completion.

Agent result retrieval and connection attribution are implemented. Results are scoped to the originating valid grant.

Do not resubmit an execution merely because it is awaiting approval.

## Required verification

Verify protected-resource discovery, authorization metadata, exact redirects, PKCE mismatch, consent denial, consent CSRF, wrong guest, expired authorization, code replay, audience mismatch and operator privilege isolation.

Preserve existing pairing and MCP regression tests.

Native Claude and ChatGPT compatibility must not be claimed until actual client connection and execution evidence exists.

## Sources

OpenAI custom MCP connections:
https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt

OpenAI authentication:
https://developers.openai.com/plugins/build/auth

Claude remote MCP connections:
https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp

MCP TypeScript SDK:
https://github.com/modelcontextprotocol/typescript-sdk

## Status

OAuth implementation is complete for the predefined client flow. Hosted Claude authorization, discovery, refund approval and bulk notification veto were demonstrated on 13 December 2026. The independent official MCP SDK client passed all six hosted governance branches using pairing. ChatGPT compatibility remains unverified. See the README for verification scope and deployment limitations.