# VetoBox

**Let agents act. Keep humans in control.**

A code-mode MCP governance gateway that pauses risky AI-agent actions inside a sandboxed JavaScript execution, asks a human to approve or veto the action, and resumes the original execution only when authorized.

Built by Team ZEROTOONE for Agent Stack 48.

[Live demo](https://vetobox-production.up.railway.app/) · [Verified WellKnown listing](https://wellknown.network/agents/vetobox) · [MCP client contract](docs/mcp-client-contract.md) · [OAuth contract](docs/native-mcp-authorization-contract.md)

## Why VetoBox?

Agents need tools to perform useful work, but exposing every tool upfront increases schema context and allowing unrestricted mutations creates operational risk. VetoBox separates reasoning from execution: an external AI client discovers relevant tools, submits JavaScript and receives governed results. VetoBox does not run its own LLM or require a model-provider API key.

The hackathon release provides isolated guest workspaces with **simulated** billing, customer database and email connectors. No real refunds, customer deletions or email deliveries occur.

## Architecture

```mermaid
flowchart TD
    A[External AI client] -->|OAuth or pairing| B[MCP gateway]
    B --> C[Progressive tool discovery]
    B --> D[QuickJS WebAssembly sandbox]
    D --> E[Governed host tool dispatcher]
    E --> F[Trusted impact and policy evaluation]
    F -->|Allowed| G[Simulated enterprise tools]
    F -->|Approval required| H[Human operator console]
    H -->|Approve and revalidate| G
    H -->|Veto| I[Terminate guarded execution]
    G -->|Result| D
    D -->|Status and result| B
    E --> J[SQLite execution and audit records]
    J -->|Scoped events| H
```

The MCP surface exposes three primitives instead of twelve individual enterprise tools:

| Primitive | Purpose |
|---|---|
| `discover_tools` | Discover relevant tool schemas and risk metadata. |
| `execute_guarded_script` | Execute bounded JavaScript through governed host calls. |
| `get_execution_status` | Poll an existing run and retrieve its temporary result. |

Risk decisions are evaluated by trusted host code, not by the model. A pending host call suspends the original execution. Approval is bound to the specific run and action and revalidated before mutation; veto terminates execution without executing that pending mutation. Earlier committed actions are not rolled back.

## Try the live demo

Open the [operator console](https://vetobox-production.up.railway.app/). Use an isolated guest workspace and the built-in simulation controls, or connect an external MCP client.

For native Claude, add the remote MCP endpoint `https://vetobox-production.up.railway.app/mcp` as a custom connector (subject to client account availability). Follow the OAuth linking and consent flow in the browser, then ask Claude to inspect duplicate payments and propose a refund. Review the pending action in VetoBox before deciding. Native Claude discovery, read-only execution, refund approval and bulk-notification veto have been demonstrated. Native ChatGPT compatibility has not been verified.

For an independent client, use the scripts below with a fresh guest workspace for each script. Generate a single-use pairing secret in the MCP connection view. Follow the terminal's explicit Veto and Approve instructions. Never publish pairing secrets or access tokens.

```bash
cd backend
VETOBOX_BASE_URL=https://vetobox-production.up.railway.app node scripts/external-refund-demo.mjs
VETOBOX_BASE_URL=https://vetobox-production.up.railway.app node scripts/external-enterprise-demo.mjs
```

| Scenario | Veto outcome | Approval outcome |
|---|---|---|
| $4,500 duplicate refund | VETOED | Simulated refund receipt |
| Bulk notification | VETOED | 12 simulated deliveries |
| Delete inactive customers | All 20 records preserved | 12 inactive records removed; 8 active retained |

All six branches passed against the hosted gateway using the official MCP SDK. The refund continuation returned the original execution marker; repeated result retrieval was consistent. The local sandbox proof additionally verifies continuation through successive approvals and runtime-capacity cleanup.

## Measured schema context

The reproducible benchmark uses compact JSON and `js-tiktoken@1.0.21` with `o200k_base`. The hypothetical direct catalog uses the actual twelve enterprise tool definitions; it is not a separately deployed MCP server.

| Upfront schema | Tools | Tokens |
|---|---:|---:|
| Direct catalog | 12 | 3,766 |
| VetoBox primitives | 3 | 577 |

**84.68% fewer upfront schema tokens; 75% fewer exposed tool definitions.**

| Scenario | Primitives + discovery call + structured payload | Primitives + discovery call + complete MCP response |
|---|---:|---:|
| Refund | 3,058 | 5,675 |
| Deletion | 3,060 | 5,668 |
| Notification | 3,063 | 5,671 |

Structured-only context is about 19% smaller than the full upfront catalog; complete discovery responses are about 50% larger. These are separately encoded serialized components, not actual provider token usage or an end-to-end task comparison. Prompts, generated scripts, execution results, human wait and provider framing are excluded. No end-to-end cost or latency savings are claimed.

Reproduce from the backend directory after installing dependencies:

```bash
npx tsx scripts/schema-benchmark.mjs
```

Raw evidence: [benchmarks/schema-context.json](benchmarks/schema-context.json).

## Local development

Prerequisites: Node.js 22.x, npm and Git. Stack: TypeScript, Express, official MCP TypeScript SDK, QuickJS WebAssembly, SQLite, React, Vite, Tailwind CSS, Zod and Vitest.

```bash
git clone https://github.com/poornasai01/vetobox.git
cd vetobox
(cd backend && npm ci && cp -n .env.example .env)
(cd frontend && npm ci)
```

Run `npm run dev` in `backend/` and, in a separate terminal, in `frontend/`.

- Operator UI: http://127.0.0.1:5173
- Backend: http://127.0.0.1:3000
- MCP: http://127.0.0.1:3000/mcp
- Health: http://127.0.0.1:3000/health

The frontend development server proxies API and health requests. The external SDK scripts default to localhost when `VETOBOX_BASE_URL` is unset.

## Configuration and deployment

See `backend/.env.example` for local configuration. The production service uses a single Railway container, serves the built frontend and backend from one origin, and mounts persistent storage at `/app/data`.

| Variable | Local default or production setting |
|---|---|
| `NODE_ENV` | development; production on Railway |
| `HOST` | 127.0.0.1 locally; 0.0.0.0 in container |
| `PORT` | 3000 |
| `VETOBOX_PUBLIC_ORIGIN` | Canonical HTTPS origin in production |
| `VETOBOX_ALLOWED_ORIGINS` | Explicit allowed production origin |
| `VETOBOX_DATABASE_PATH` | Absolute persistent database path in production |
| `VETOBOX_PROXY_MODE` | direct in current deployment |

Never commit environment secrets or local databases. The public MCP endpoint requires authorization; OAuth metadata and health endpoints are public. WellKnown registry publication is verified and its endpoint probe passed; this is not an integration that consumes WellKnown's discovery API.

## Verification

Latest reported full local regression (13 December 2026): **1,291 tests passed** (1,129 backend across 58 files; 162 frontend across 9 files). Backend and frontend builds passed, frontend lint reported zero warnings/errors and both dependency audits reported zero vulnerabilities at the time of testing.

```bash
cd backend
npm run typecheck
npx tsc --project tests/tsconfig.json --noEmit
npx tsc --project scripts/tsconfig.json --noEmit
npm test
npm run proof:sandbox
npm run build
npm audit
cd ../frontend
npm test
npm run lint
npm run build
npm audit
```

Security checks include guest isolation, OAuth PKCE and consent, pairing replay protection, grant-scoped result retrieval, cumulative impact enforcement, veto handling, runtime resource limits and targeted credential scans. Hosted unauthenticated MCP and operator endpoints returned 401. Supplied deployment and network logs showed no credential exposure in the reviewed fields. These checks are not a comprehensive penetration test or security certification.

## Known limitations

- Guest-only simulated enterprise connectors; no real external business mutations, enterprise identity system or arbitrary upstream integrations.
- Process-local authorization grants and suspended VMs do not survive restarts. SQLite stores audit and execution metadata; raw results are temporary. Persistent volume mounting is confirmed, but hosted retention across redeployment has not been independently demonstrated.
- Single-instance deployment. Direct proxy mode can cause clients to share IP-based rate limits behind Railway; forwarded headers are not blindly trusted.
- No refresh tokens or dynamic OAuth client registration. Native Claude has been tested; other native clients are not claimed as verified.
- Benchmarks quantify schema context only. No measured end-to-end model-cost or latency comparison.

## AI-assisted development and license

ChatGPT assisted with architecture, implementation, debugging and code review. Human decisions, local verification and hosted acceptance were performed by the project developer. MIT license.
