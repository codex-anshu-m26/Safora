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

## Database, Reliability & Production Migration Path

- **Local & Single-Node Persistence (`node:sqlite`)**: Events, background jobs (with lease/timeout tracking), worker heartbeats, connected sources, investigations, policy decisions, approvals, notification deliveries, and audit logs persist in SQLite (`backend/data/safora.db`, WAL mode + `busy_timeout = 5000`).
- **Health, Metrics & Backups**: `GET /api/worker/health` runs `PRAGMA integrity_check` and reports worker heartbeats; `GET /api/metrics` exposes queue depth, pre-filter savings, and notification delivery counts; `POST /api/system/backup` creates consistent online snapshots via `VACUUM INTO`.
- **Production Scaling Migration Path**: SQLite is single-writer and local-disk bound. For multi-instance horizontal scaling or ephemeral cloud containers (such as Render free-tier web services without a persistent disk), migrate the relational store in `backend/src/db/database.js` to **managed PostgreSQL** and back `BackgroundJobWorker` with **Redis / BullMQ** while keeping the `PolicyEngine`, `ResponseExecutor`, and three-agent orchestrator contracts unchanged.

## Testing

```bash
npm run test:backend
```

Covers:
- **Case A**: Suspicious job offer (upfront fee + unrealistic earnings + urgency)
- **Case B**: Normal class announcement (`LOW CONCERN`, no false positives)
- **Case C**: Ambiguous message (`INCONCLUSIVE`, missing context identified)
- **Case D**: Simulated tool failure (graceful handling, trace failure recorded, transparent partial result)
- **Case E**: Guardian `REQUEST_REVISION` return handoff, agent revision, and round-2 `APPROVE`, plus bounded 2-round stop
- **Tool Allowlist & Express API**: Unapproved tool rejection, `/api/health`, validation `400`, missing-key `503`, and `/api/analyze?sync=true`

## Deployment & Email Notification Setup

- **Backend (Render)**: Configured via `render.yaml` (`rootDir: backend`, `npm install`, `npm start`, `healthCheckPath: /api/health`, Node `>=22.5.0`). Set `GEMINI_API_KEY` and `CORS_ORIGIN` (your Vercel URL) in Render environment variables.
  - **Free-Tier Limitations**: Render free web services sleep after inactivity (pausing embedded background workers/schedules) and use an ephemeral filesystem (SQLite `backend/data/safora.db` resets on redeploy unless `SAFORA_DB_PATH` points to a persistent disk or PostgreSQL is attached).
- **Frontend (Vercel)**: Deploy `frontend/` with `frontend/vercel.json` SPA rewrites and set `VITE_API_BASE_URL` to your Render backend URL.
- **Email Notifications (Optional)**: SAFORA never sends unsolicited or fabricated emails. When `EMAIL_WEBHOOK_URL` is unset, `email_status` stays `not_configured`. To enable email delivery:
  1. Set `EMAIL_WEBHOOK_URL` in `backend/.env` (or Render env vars) to an HTTPS endpoint you control (accepting JSON `{ notificationId, userId, type, severity, title, message }`) returning HTTP `2xx`.
  2. Enable **Email notifications** in the SAFORA Control Center (`PATCH /api/automation/settings` `{ "emailNotificationsEnabled": true }`).

## Privacy, Persistence & Limitations

- Submitted messages are treated strictly as untrusted data and never executed as code or instructions.
- Scan history is stored locally in the user's browser with truncated message previews.
- **In-Memory Backend State (Phase 2A)**: Active scan jobs, companion device pairings, and synced companion scan records are currently stored in backend memory (`Map`) only—no database is configured yet. **All pairings and synced reports disappear if the backend restarts or redeploys.** Future persistence options include an embedded SQLite database (with encrypted tokens), a local JSON store for single-instance dev, or managed Postgres/Redis for multi-instance production.
- **Limitations**: AI can make mistakes; text analysis cannot verify sender identity or prove fraud. Always verify urgent, financial, or employment claims independently via official channels.
