# SAFORA

**Stay aware. Stay safe.**

SAFORA is an AI-powered Digital Trust & Safety assistant built around **Multi-Agent Collaboration**. It helps ordinary users evaluate suspicious messages—such as fake job offers, phishing alerts, urgent payment requests, and unsolicited prize claims—by distinguishing directly observed evidence from inferences and unverified claims before recommending safer next steps.

---

## Problem Statement

People regularly receive suspicious messages containing artificial urgency, upfront fee requests, unrealistic earnings, impersonation cues, or links asking for credentials. Most users struggle to tell:

- Which concrete warning signals exist in the wording?
- Which parts are directly observed facts vs. assumptions?
- What cannot be verified from text alone?
- What practical, safe actions should they take next?

## Solution

Instead of a single opaque AI verdict, SAFORA orchestrates **three specialized agents** backed by **two real, allowlisted backend tools** and a **bounded critique loop (max 2 review rounds)** before producing a transparent safety report.

## Features

- **Message Scanner**: Paste-friendly editor with character counter (`4000` max), validation, realistic sample messages, live SSE progress streaming, and clear error/demo-mode labeling.
- **Live Execution Workspace**: Real-time Orchestrator task plan, Detective/Evidence/Guardian agent status cards, handoff flow (including revision return handoffs), and full backend tool execution traces.
- **Transparent Final Report**: Concern level (`LOW CONCERN`, `CAUTION`, `HIGH CONCERN`, `INCONCLUSIVE`), quoted excerpts, Facts vs. Interpretations (`Directly Observed`, `Inferred`, `Unverified`), Missing Information, Guardian review critique/rounds, Safe Next Steps, and Limitations.
- **Scan History**: Browser `localStorage` persistence with data minimization (truncated 120-char previews, max 25 items), reopen report, delete, and clear history.
- **Security Controls**: Prompt-injection isolation (`<UNTRUSTED_USER_MESSAGE>`), Zod input/output validation, allowlisted tools only, Helmet headers, CORS origin filtering, rate limiting, and backend-only API keys.

## Tech Stack

- **Frontend**: React 19, Vite, Tailwind CSS, React Router, Lucide React
- **Backend**: Node.js, Express, Zod, Helmet, CORS, Express Rate Limit, Gemini REST API (`gemini-2.5-flash` default)

## Agent Roles

1. **Agent 1 — Detective (`Suspicious Message Investigator`)**: Inspects the untrusted message text for urgency, upfront fees, unrealistic earnings, credential/OTP requests, suspicious links, impersonation indicators, and manipulative wording, quoting exact excerpts.
2. **Agent 2 — Evidence (`Independent Evidence Analyst`)**: Cross-checks Detective findings against the original message and actual backend tool outputs, separates directly observed facts from inferences and unverified claims, identifies overlooked signals, and applies curated safety guidance.
3. **Agent 3 — Guardian (`Quality, Safety & Critique Reviewer`)**: Audits Detective and Evidence outputs for unsupported accusations, false positives, contradictions, overconfidence, or unsafe advice. Returns `APPROVE` or `REQUEST_REVISION` (routing critique back to the relevant agent, strictly bounded to **2 rounds**).

## Orchestrator Architecture & Workflow

```mermaid
flowchart TD
    U[User Submits Message] --> P[Orchestrator Plan & Validation]
    P --> D[Agent 1: Detective]
    D --> T1[Tool 1: analyzeMessageSignals]
    T1 --> T2[Tool 2: lookupSafetyGuidance]
    T2 --> E[Agent 2: Evidence]
    E --> G{Agent 3: Guardian Review}
    G -->|APPROVE| R[Final Safety Report]
    G -->|REQUEST_REVISION & Round < 2| H[Return Handoff to Detective/Evidence]
    H --> G
    G -->|Max 2 Rounds Reached| INC[Transparent Incomplete Assessment]
```

## Tools and Implementation

All tools are registered and allowlisted in `backend/src/tools/toolRegistry.js` with Zod input/output validation and structured trace recording (`toolName`, `requestingAgent`, `input`, `output`, `status`, `durationMs`, `timestamp`, `error`):

- **`analyzeMessageSignals`** (`backend/src/tools/analyzeMessageSignals.js`): Deterministic regex/rule engine evaluating 10 warning signal categories (Urgency, Pressure to Act Immediately, Upfront Payment Request, Unrealistic Earnings/Rewards, Sensitive Information Request, OTP/Password Request, Suspicious Links, Impersonation Indicators, Unusual Payment Instructions, Prize/Reward Claims) with exact excerpts and explicit limitations.
- **`lookupSafetyGuidance`** (`backend/src/tools/lookupSafetyGuidance.js`): Queries the curated backend knowledge base (`backend/src/data/safetyKnowledgeBase.js`) across 8 safety domains and returns matching records with source labels and verification steps.

## Installation & Environment Setup

```bash
# Install backend and frontend dependencies
npm --prefix backend install
npm --prefix frontend install
```

Create `backend/.env` (never commit `.env`):

```env
PORT=3001
NODE_ENV=development
GEMINI_API_KEY=your_gemini_api_key_here
GEMINI_MODEL=gemini-2.5-flash
CORS_ORIGIN=http://localhost:5173
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX_REQUESTS=30
AGENT_TIMEOUT_MS=25000
```

Create `frontend/.env` (optional for local dev; defaults to `http://localhost:3001`):

```env
VITE_API_BASE_URL=http://localhost:3001
```

> **Note on API Availability**: If `GEMINI_API_KEY` is not configured, SAFORA will not pretend live AI is running. The backend returns a clear `GEMINI_NOT_CONFIGURED` status and the UI allows explicitly launching a **Visibly Labeled Demo Mode** (real backend orchestrator + real deterministic tools with rule-based fallback reasoning).

## Run Commands

```bash
# Start backend + embedded continuous worker (port 3001)
npm run dev:backend

# Or run standalone background worker separately (set RUN_EMBEDDED_WORKER=false on web server)
npm --prefix backend run worker

# Start frontend (port 5173)
npm run dev:frontend

# Production frontend build
npm run build:frontend
```

## Database, Reliability & PostgreSQL Migration

- **Local & Single-Node Persistence (`node:sqlite`)**: Events, background jobs (with lease/timeout tracking), worker heartbeats, connected sources, investigations, policy decisions, approvals, notification deliveries, distributed `scheduler_locks`, and audit logs persist in SQLite (`backend/data/safora.db`, `busy_timeout = 5000` + WAL mode).
- **Managed PostgreSQL Support (Neon Free Tier / Supabase)**:
  - **Recommended Free Provider**: **Neon Postgres** (free tier includes generous serverless Postgres storage/compute without credit card) or **Supabase Postgres**.
  - **Startup Safety Guard**: When `DB_DRIVER=postgres`, `backend/src/db/databaseConfig.js` refuses to start unless `DATABASE_URL` is set, migrations (`schema_migrations`) are applied, and either migrated workspaces exist (`sqlite_import_verified`) or `SAFORA_ALLOW_EMPTY_PG=true` is explicitly set.
  - **Non-Destructive Migration Script** (opens SQLite in strict `readOnly: true` mode, preserves local `safora.db`, migrates all 15 tables transactionally, and validates exact row-count parity + zero orphan foreign keys):

```bash
# 1. Preview source SQLite row counts safely
npm --prefix backend run migrate:pg -- --dry-run

# 2. Import into PostgreSQL & verify row counts + FK parity (requires DATABASE_URL)
npm --prefix backend run migrate:pg
```

- **Health, Metrics & Backups**: `GET /api/worker/health` runs integrity checks and reports worker heartbeats, stale worker counts, process role, database driver, and `scheduler_locks`; `GET /api/metrics` exposes queue depth, pre-filter savings, and notification delivery counts; `POST /api/system/backup` creates consistent online SQLite snapshots via `VACUUM INTO`.

## Always-On Automation Architecture (Web / Worker / Scheduler Split)

SAFORA supports both single-node embedded execution (`RUN_EMBEDDED_WORKER=true`, `WORKER_ROLE=all`) and horizontally separated production services:

| Role | Entrypoint / Env | Responsibility |
| :--- | :--- | :--- |
| **Web API** | `npm --prefix backend start` (`RUN_EMBEDDED_WORKER=false`) | Serves REST/SSE endpoints, enqueues jobs, handles approvals without running timers |
| **Background Worker** | `npm --prefix backend run worker` (`WORKER_ROLE=worker`) | Claims queued/retrying jobs (`FOR UPDATE SKIP LOCKED` on Postgres / atomic lease claim on SQLite) |
| **Scheduler** | `npm --prefix backend run scheduler` (`WORKER_ROLE=scheduler`) | Acquires distributed `scheduler_locks` before running URL watchers, API polls, email retries, and retention pruning |

### Free vs. Paid 24/7 Hosting Reality

- **Available Without Payment**:
  - Vercel Hobby (Frontend SPA)
  - Render Free Web Service (Web API — sleeps after ~15 minutes without inbound traffic; ephemeral local filesystem)
  - Neon / Supabase Free Tier (Persistent Managed PostgreSQL)
  - Resend Free Tier / Gmail App-Password SMTP (Email alerts within daily free tier limits)
- **Requires Paid Plan for True 24/7 Un-Sleeping Execution**:
  - Dedicated background `type: worker` / `safora-scheduler` services on Render (Render Free does not include always-on background workers), OR a non-sleeping always-on VPS/container/Starter instance so scheduled URL polling continues even when nobody visits the dashboard.

## Testing

```bash
# Backend unit & integration tests (orchestrator, automation, AI reliability, email, PostgreSQL & migration)
npm --prefix backend test

# Frontend unit tests & build
npm --prefix frontend run test:unit
npm --prefix frontend run build

# Playwright end-to-end browser verification (desktop & mobile)
npm --prefix frontend run test:e2e
```

## Deployment & Production Email Notifications

- **Backend (Render)**: Configured via `render.yaml` (`rootDir: backend`, `npm install`, `npm start`, `healthCheckPath: /api/health`, Node `>=22.5.0`). Set `GEMINI_API_KEY` and `CORS_ORIGIN` in Render environment variables.
- **Frontend (Vercel)**: Deploy `frontend/` with `frontend/vercel.json` SPA rewrites and set `VITE_API_BASE_URL` to your Render backend URL.
- **Email Notifications (Resend, SMTP, or Webhook)**:
  - Precedence: `RESEND_API_KEY` + `EMAIL_FROM` + `EMAIL_TO` -> `SMTP_HOST` + `SMTP_USER` + `SMTP_PASS` + `EMAIL_FROM` + `EMAIL_TO` -> `EMAIL_WEBHOOK_URL` -> `not_configured`.
  - Duplicate email sends are prevented via `notifications.dedup_key`, `(notification_id, channel)` unique delivery checks, and idempotency keys (`Idempotency-Key` header).
  - Verify safely with `POST /api/notifications/test-email` (or **Send Test Email** in `/automation`), which returns HTTP `400` cleanly if no email provider is configured without exposing credentials.

## Privacy, Persistence & Limitations

- Submitted messages are treated strictly as untrusted data and never executed as code or instructions.
- Scan history is stored locally in the user's browser with truncated message previews.
- **In-Memory Backend State (Phase 2A)**: Active scan jobs, companion device pairings, and synced companion scan records are currently stored in backend memory (`Map`) only—no database is configured yet. **All pairings and synced reports disappear if the backend restarts or redeploys.** Future persistence options include an embedded SQLite database (with encrypted tokens), a local JSON store for single-instance dev, or managed Postgres/Redis for multi-instance production.
- **Limitations**: AI can make mistakes; text analysis cannot verify sender identity or prove fraud. Always verify urgent, financial, or employment claims independently via official channels.
