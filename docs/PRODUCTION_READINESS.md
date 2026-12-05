# SAFORA Production Readiness & Operations Runbook

## 1. Deployment Architecture

SAFORA uses a split-capable runtime backed by **PostgreSQL** (Neon / Supabase) when deployed in production and **SQLite** (`backend/data/safora.db`) for local single-node development:

- **Frontend (Vercel Hobby / Static SPA)**: React 19 + Vite bundle (`frontend/`), SPA rewrites configured in [vercel.json](file:///c:/Users/HP/OneDrive/Desktop/Safora/frontend/vercel.json), communicating with the Backend REST + SSE API (`VITE_API_BASE_URL`).
- **Backend Web API (`backend/src/server.js`)**: Express.js HTTP/SSE server (`npm --prefix backend start`), with `/api/health` readiness checks. In single-node embedded mode (`RUN_EMBEDDED_WORKER=true`), it runs `BackgroundJobWorker({ role: 'all' })`. In multi-service production (`RUN_EMBEDDED_WORKER=false`), it handles HTTP/SSE requests cleanly without background polling timers.
- **Dedicated Background Worker (`backend/src/worker.js`)**: Consumes queued/retrying `background_jobs` independently of API restarts (`WORKER_ROLE=worker npm --prefix backend run worker`) using PostgreSQL `FOR UPDATE OF j SKIP LOCKED`.
- **Dedicated Scheduler (`backend/src/scheduler.js`)**: Runs distributed monitoring ticks (`scheduler_locks`), pending email delivery retries, and retention pruning (`WORKER_ROLE=scheduler npm --prefix backend run scheduler`).
- **Managed PostgreSQL (Neon)**: Stores all 19 relational tables (`workspaces`, `automation_settings`, `connected_sources`, `events`, `background_jobs`, `investigations`, `policy_decisions`, `action_executions`, `approvals`, `notifications`, `notification_deliveries`, `audit_logs`, `worker_heartbeats`, `provider_health`, `scheduler_locks`, `device_pairings`, `device_tokens`, `device_synced_scans`, `interactive_scans`, plus `schema_migrations`).

### Hosting Limitations (Render Free vs. Always-On Production)

- **Render Free Web Service** spins down after ~15 minutes without inbound HTTP traffic and does not support free background `type: worker` services. While asleep, continuous background URL monitoring, scheduled polling, and queued email retries pause until woken by an HTTP request.
- **Always-On Production** requires a paid non-sleeping tier for Web API plus separate Worker and Scheduler worker services (as commented in [render.yaml](file:///c:/Users/HP/OneDrive/Desktop/Safora/render.yaml)) connected to external Managed PostgreSQL (`DB_DRIVER=postgres`).

---

## 2. Required & Optional Environment Variables (Names Only)

### Backend (`backend/.env` or Host Dashboard)
- **Server & Security**: `PORT`, `NODE_ENV`, `CORS_ORIGIN`, `TRUST_PROXY`, `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX_REQUESTS`, `PAIR_RATE_LIMIT_MAX`
- **Database**: `DB_DRIVER` (`sqlite` or `postgres`), `DATABASE_URL` (pooled runtime URL — least-privilege `safora_runtime`), `MIGRATION_DATABASE_URL` (direct unpooled owner URL used locally/CI only during schema/data migrations — never set on web runtime), `TEST_DATABASE_URL` (staging/testing only), `SAFORA_DB_PATH` (SQLite only), `SAFORA_ALLOW_EMPTY_PG`, `PGSSLMODE`, `PG_POOL_MAX`, `PG_CONNECT_TIMEOUT_MS`, `PG_SSL_REJECT_UNAUTHORIZED`
- **Worker & Scheduler Separation**: `RUN_EMBEDDED_WORKER` (`true` | `false`), `WORKER_ROLE` (`all` | `worker` | `scheduler`), `MAX_CONCURRENT_INVESTIGATIONS`, `SCHEDULER_LOCK_TTL_MS`, `WORKER_STALE_MS`
- **Gemini AI & Circuit Breaker**: `GEMINI_API_KEY`, `GEMINI_MODEL`, `AGENT_TIMEOUT_MS`, `GEMINI_MAX_CONCURRENT`, `GEMINI_MIN_DELAY_MS`, `GEMINI_MAX_RETRIES`, `GEMINI_BACKOFF_BASE_MS`, `GEMINI_BACKOFF_MAX_MS`, `GEMINI_INLINE_RETRY_CEILING_MS`, `GEMINI_WORKSPACE_RPM_LIMIT`, `GEMINI_CIRCUIT_FAILURE_THRESHOLD`, `GEMINI_CIRCUIT_COOLDOWN_MS`, `MAX_CIRCUIT_DEFERRALS`
- **Email Notifications (One provider)**:
  - Resend: `RESEND_API_KEY`, `EMAIL_FROM`, `EMAIL_TO`
  - SMTP: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`, `EMAIL_TO`
  - Webhook: `EMAIL_WEBHOOK_URL`

### Frontend (`frontend/.env` or Vercel)
- `VITE_API_BASE_URL` (backend base origin without trailing `/api`)

---

## 3. Non-Destructive Database Migration Procedure

`backend/scripts/migrate-sqlite-to-postgres.js` opens SQLite in `readOnly: true` mode, requires explicit target confirmation, applies schema migrations transactionally, and validates 15-table row parity and zero foreign-key orphans.

1. **Empty Production Database Schema Initialization & Role Grants (`safora_runtime`)**:
   - Dry-run verification: `npm --prefix backend run migrate:pg:schema -- --target=production --dry-run`
   - Confirmed schema migration + least-privilege runtime grants (`MIGRATION_DATABASE_URL` direct owner connection):
     `node backend/scripts/migrate-postgres-schema.js --target=production --confirm --confirm-production --grant-app-role=safora_runtime`
2. **Create a Verified SQLite Safety Backup** (SHA-256 checksum & size verification):
   Copy `backend/data/safora.db` cleanly via SQLite online backup (`POST /api/system/backup` when on SQLite, or safe offline snapshot in `backend/data/backups/`).
2. **Dry-Run Verification against Target PostgreSQL**:
   - Staging target (`TEST_DATABASE_URL`):
     `npm --prefix backend run migrate:pg:staging`
   - Production target (`DATABASE_URL`):
     `node backend/scripts/migrate-sqlite-to-postgres.js --target=production --dry-run`
3. **Execute Confirmed Import**:
   - Staging: `node backend/scripts/migrate-sqlite-to-postgres.js --target=staging --confirm`
   - Production (only with explicit authorization): `node backend/scripts/migrate-sqlite-to-postgres.js --target=production --confirm`
4. **Startup Safety Guard**: `verifyDatabaseStartupGuard()` prevents booting with `DB_DRIVER=postgres` against an unmigrated or empty unverified PostgreSQL database unless `SAFORA_ALLOW_EMPTY_PG=true` is explicitly set.

---

## 4. Backup & Restore Procedure

- **SQLite Mode (`DB_DRIVER=sqlite`)**:
  - **Backup**: Trigger `POST /api/system/backup` (`DbMaintenanceService.createBackup()` executes online `VACUUM INTO` into `backend/data/backups/`, keeping up to 5 recent snapshots). Verify with SHA-256 hash.
  - **Restore**: Stop server/worker processes, verify backup integrity (`PRAGMA integrity_check`), and replace `backend/data/safora.db` from the verified backup file before restarting.
- **PostgreSQL Mode (`DB_DRIVER=postgres`)**:
  - **Backup**: Enable Managed Neon / Supabase point-in-time recovery (PITR) branches or automated scheduled `pg_dump --format=custom --no-owner` snapshots stored in encrypted object storage. (Local SQLite `VACUUM INTO` endpoints intentionally return HTTP `400` in Postgres mode.)
  - **Restore**: Restore a Neon point-in-time branch or restore dump into a clean target database via `pg_restore`, verify `verifyMigrationReadiness()` and zero FK orphans, then point `DATABASE_URL` to the restored endpoint.

---

## 5. Worker, Scheduler & API Startup Instructions

### Single-Node Mode (Dev / Free Web Tier)
- `DB_DRIVER=sqlite` (or `postgres`), `RUN_EMBEDDED_WORKER=true`, `WORKER_ROLE=all`
- Start: `npm --prefix backend start`

### Separated Production Services (Recommended Always-On)
1. **API Service**: `DB_DRIVER=postgres`, `RUN_EMBEDDED_WORKER=false` -> `npm --prefix backend start`
2. **Worker Service(s)**: `DB_DRIVER=postgres`, `WORKER_ROLE=worker` -> `npm --prefix backend run worker`
3. **Scheduler Service**: `DB_DRIVER=postgres`, `WORKER_ROLE=scheduler` -> `npm --prefix backend run scheduler`

Each process runs `verifyDatabaseStartupGuard()`, `geminiClient.initializePersistence(runtimeDb)`, binds SIGINT/SIGTERM handlers calling `backgroundWorker.stop(5000)` and `closeRuntimeDatabase()`, and never steals active leases owned by other live workers.

---

## 6. Monitoring & Health Endpoints

- `GET /api/health` — Returns service liveness, `databaseDriver`, `geminiConfigured`, active `geminiModel`, and `allowlistedTools` (no secrets).
- `GET /api/worker/health` — Returns `status`, `currentWorkerId`, `role`, `databaseDriver`, `embeddedRunning`, `pollRunning`, `schedulerRunning`, `workers` (`worker_heartbeats`), `staleWorkersCount`, `schedulerLocks`, `provider` circuit breaker telemetry, and live DB `integrity` counts.
- `GET /api/metrics` (authenticated) — Workspace queue counts, recovering jobs, completed/incomplete/failed investigation totals, deterministic pre-filter savings, agent success/failure counts, and notification delivery breakdown.

---

## 7. Rollback Procedure

1. **Application Code Rollback**: Revert deployment to previous known-good release on Render/Vercel and restart processes.
2. **PostgreSQL Runtime Rollback (Prior to Exclusive PG Writes)**: Switch `DB_DRIVER` back to `sqlite` (if still within pre-cutover validation window). Once live traffic writes exclusively to PostgreSQL, keep `DB_DRIVER=postgres` and restore a Neon PITR branch or backup snapshot instead of reverting to stale SQLite.

---

## 8. Known Limitations & Outstanding Risks

1. **External Email Credentials Not Configured Locally**: Live delivery via Resend / SMTP / Webhook has not been externally verified because credentials are not set in local `.env`; Resend, SMTP, and Webhook dispatch paths are verified through automated mocked provider tests and HTTP error-handling tests.
2. **Gemini Quota Constraints**: External live Gemini calls remain subject to the configured API key quota and circuit breaker limits; when exhausted or missing, SAFORA switches transparently to bounded deferral and deterministic fallback without fabricating AI confidence.
3. **Render Free Tier Sleep**: Free web instances sleep after ~15m inactivity and lack persistent background workers.
4. **Workspace Token Auth & Global Daily Spend Cap**: Workspace sessions use bearer tokens (`localStorage` `safora_workspace_token_v1`) created on demand rather than OAuth/user accounts, and anonymous `/api/analyze` throttling is per-IP + per-workspace RPM without a global daily token spend cap.
5. **Interactive Scan Mid-Execution Recovery**: Raw message text is kept transient in memory during execution (`interactive_scans` stores redacted previews only), so completed interactive scans survive restarts intact while scans interrupted mid-execution transition cleanly to `failed` on startup rather than re-running silently.
