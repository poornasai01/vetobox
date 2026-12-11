# VetoBox

**Let agents act. Keep humans in control.**

VetoBox is a code-mode MCP gateway and mid-script
governance sandbox for AI agents.

Built for the Agent Stack 48 AI Agents Hackathon
by Team ZEROTOONE.

## Project vision

VetoBox aims to combine progressive tool discovery,
isolated JavaScript execution, deterministic policy
enforcement, and real-time human approval.

The project is currently under active development.
Planned capabilities should not be interpreted as
completed features.

## Technology stack

- Node.js 22
- TypeScript
- Express
- React
- Vite
- Tailwind CSS
- Zod
- QuickJS WebAssembly
- Vitest

## Repository structure

```text
vetobox/
├── backend/
├── frontend/
├── benchmarks/
├── docs/
├── scripts/
├── LICENSE
└── README.md
```

## Prerequisites

- Node.js 22.x
- npm
- Git

## Local setup

Clone the repository:

```bash
git clone https://github.com/poornasai01/vetobox.git
cd vetobox
```

Install backend dependencies:

```bash
cd backend
npm ci
cp -n .env.example .env
```

Install frontend dependencies:

```bash
cd ../frontend
npm ci
```

## Development

Start the backend from the backend directory:

```bash
npm run dev
```

Start the frontend in a separate terminal from
the frontend directory:

```bash
npm run dev
```

Local endpoints:

- Frontend: http://127.0.0.1:5173
- Backend: http://127.0.0.1:3000
- Health: http://127.0.0.1:3000/health

The frontend development server proxies /api
and /health requests to the backend.

## Verification

Backend:

```bash
cd backend
npm test
npm run typecheck
npm run build
```

Frontend:

```bash
cd frontend
npm run lint
npm run build
```

## Environment configuration

Copy backend/.env.example to backend/.env.

| Variable | Default |
|----------|---------|
| NODE_ENV | development |
| PORT | 3000 |
| HOST | 127.0.0.1 |

Never commit actual environment files, credentials,
or local database files.

## Development status

VetoBox is being implemented incrementally.

Core MCP integration, guarded execution, approval
workflows, persistence and the operator console
are planned for subsequent development phases.

## AI-assisted development

ChatGPT is used for architecture, implementation
assistance, debugging and code review. Additional
AI development tools, if used, will be disclosed
in the final project submission.

## License

MIT