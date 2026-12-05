import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import dotenv from 'dotenv';
import { PostgresDatabase } from '../src/db/postgresAdapter.js';
import { POSTGRES_TABLE_ORDER } from '../src/db/postgresSchema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const TABLE_PK_MAP = {
  workspaces: 'id',
  automation_settings: 'user_id',
  connected_sources: 'id',
  events: 'id',
  background_jobs: 'id',
  investigations: 'id',
  policy_decisions: 'id',
  action_executions: 'id',
  approvals: 'id',
  notifications: 'id',
  notification_deliveries: 'id',
  audit_logs: 'id',
  worker_heartbeats: 'worker_id',
  provider_health: 'provider',
  scheduler_locks: 'lock_name',
  device_pairings: 'id',
  device_tokens: 'id',
  device_synced_scans: 'id',
  interactive_scans: 'id',
};

const VALID_TARGETS = new Set(['staging', 'production']);

/**
 * Formats non-secret destination identity fields from a PostgreSQL URL.
 * Never returns username, password, query tokens, or raw connection string.
 */
export function formatSafeDestinationIdentity(connectionString, target, envVar) {
  let parsed;
  try {
    parsed = new URL(String(connectionString || '').trim());
  } catch {
    throw new Error(`Invalid PostgreSQL connection URL format in ${envVar} (credentials redacted).`);
  }
  if (!/^postgres(ql)?:$/i.test(parsed.protocol) || !parsed.hostname) {
    throw new Error(`Invalid PostgreSQL scheme or host in ${envVar} (credentials redacted).`);
  }
  return {
    target,
    envVar,
    host: parsed.hostname,
    port: parsed.port || '5432',
    database: parsed.pathname.replace(/^\//, '') || '(default)',
    sslMode: parsed.searchParams.get('sslmode') || 'default',
    credentialsRedacted: true,
  };
}

/**
 * Explicitly resolves staging (TEST_DATABASE_URL) vs production (DATABASE_URL).
 * Never silently falls back between environments and blocks staging runs pointing at production.
 */
export function resolveMigrationDestination({ target, env = process.env } = {}) {
  const normalizedTarget = typeof target === 'string' ? target.trim().toLowerCase() : '';
  if (!VALID_TARGETS.has(normalizedTarget)) {
    throw new Error(
      'Explicit migration target is required: pass --target=staging (TEST_DATABASE_URL) or --target=production (DATABASE_URL). No implicit fallback is allowed.'
    );
  }

  const stagingUrl = env.TEST_DATABASE_URL?.trim() || '';
  const productionUrl = env.DATABASE_URL?.trim() || '';

  if (normalizedTarget === 'staging') {
    if (!stagingUrl) {
      throw new Error(
        'Staging migration requires TEST_DATABASE_URL to be configured. Refusing to fall back to DATABASE_URL.'
      );
    }
    const stagingIdentity = formatSafeDestinationIdentity(stagingUrl, 'staging', 'TEST_DATABASE_URL');

    if (productionUrl) {
      if (stagingUrl === productionUrl) {
        throw new Error(
          'Production protection blocked staging migration: TEST_DATABASE_URL matches DATABASE_URL.'
        );
      }
      try {
        const prodIdentity = formatSafeDestinationIdentity(productionUrl, 'production', 'DATABASE_URL');
        if (
          prodIdentity.host.toLowerCase() === stagingIdentity.host.toLowerCase() &&
          prodIdentity.database.toLowerCase() === stagingIdentity.database.toLowerCase() &&
          prodIdentity.port === stagingIdentity.port
        ) {
          throw new Error(
            `Production protection blocked staging migration: TEST_DATABASE_URL points to the same host and database (${stagingIdentity.host}/${stagingIdentity.database}) as DATABASE_URL.`
          );
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Production protection')) {
          throw err;
        }
      }
    }

    return {
      target: 'staging',
      envVar: 'TEST_DATABASE_URL',
      connectionString: stagingUrl,
      identity: stagingIdentity,
    };
  }

  if (!productionUrl) {
    throw new Error(
      'Production migration requires DATABASE_URL to be configured. Refusing to fall back to TEST_DATABASE_URL.'
    );
  }

  return {
    target: 'production',
    envVar: 'DATABASE_URL',
    connectionString: productionUrl,
    identity: formatSafeDestinationIdentity(productionUrl, 'production', 'DATABASE_URL'),
  };
}

export function parseMigrationCliArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  let dryRun = false;
  let confirm = false;
  let confirmProduction = false;
  let target = null;

  for (let i = 0; i < args.length; i++) {
    const token = String(args[i]);
    if (token === '--dry-run') {
      dryRun = true;
    } else if (token === '--confirm') {
      confirm = true;
    } else if (token === '--confirm-production') {
      confirmProduction = true;
    } else if (token.startsWith('--target=')) {
      target = token.slice('--target='.length);
    } else if (token === '--target' && args[i + 1]) {
      target = String(args[i + 1]);
      i++;
    }
  }

  return { dryRun, confirm, confirmProduction, target };
}

export async function migrateSqliteToPostgres({
  sqlitePath = process.env.SAFORA_DB_PATH || path.resolve(__dirname, '../data/safora.db'),
  pgDb = null,
  dryRun = false,
  target = null,
  confirm = false,
  confirmProduction = false,
  env = process.env,
} = {}) {
  let destination = null;
  if (target !== null && target !== undefined && String(target).trim() !== '') {
    destination = resolveMigrationDestination({ target, env });
  } else if (!dryRun && !pgDb) {
    // Require explicit --target=staging or --target=production whenever connecting via env
    destination = resolveMigrationDestination({ target, env });
  }

  if (!dryRun) {
    if (!confirm) {
      throw new Error(
        'Migration aborted: explicit confirmation is required (--confirm or { confirm: true }). Run with --dry-run first to inspect row counts.'
      );
    }
    if (destination?.target === 'production' && !confirmProduction) {
      throw new Error(
        'Production migration requires extra explicit confirmation (--confirm-production or { confirmProduction: true }).'
      );
    }
  }

  // Always open source SQLite read-only so local/production DB is never modified or deleted
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  let ownedPg = false;
  let targetPg = pgDb;

  try {
    const existingSqliteTables = new Set(
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all()
        .map((r) => r.name)
    );

    const sourceCounts = {};
    const tableRows = {};
    for (const table of POSTGRES_TABLE_ORDER) {
      if (!existingSqliteTables.has(table)) {
        sourceCounts[table] = 0;
        tableRows[table] = [];
        continue;
      }
      const rows = sqlite.prepare(`SELECT * FROM ${table}`).all();
      sourceCounts[table] = rows.length;
      tableRows[table] = rows;
    }

    const sqliteFkViolations = sqlite.prepare('PRAGMA foreign_key_check').all();

    if (dryRun) {
      return {
        ok: sqliteFkViolations.length === 0,
        dryRun: true,
        sqlitePath,
        destinationIdentity: destination?.identity || null,
        sqliteForeignKeyViolations: sqliteFkViolations.length,
        sourceCounts,
      };
    }

    if (sqliteFkViolations.length > 0) {
      throw new Error(
        `Refusing migration: source SQLite database failed PRAGMA foreign_key_check (${sqliteFkViolations.length} violations).`
      );
    }

    if (!targetPg) {
      targetPg = new PostgresDatabase({ connectionString: destination.connectionString });
      ownedPg = true;
    }

    await targetPg.runMigrations();

    // Verify destination server identity when available on real PostgreSQL
    let liveDbName = destination?.identity?.database || null;
    try {
      const dbMeta = await targetPg.get(`SELECT current_database() AS database_name`);
      if (dbMeta?.database_name) {
        liveDbName = dbMeta.database_name;
      }
    } catch {
      // Ignore on lightweight SQLite-backed mock pools in tests
    }

    // Refuse import if destination already contains unexpected existing application rows
    const nonEmptyTables = [];
    for (const table of POSTGRES_TABLE_ORDER) {
      const existingRow = await targetPg.get(`SELECT COUNT(*)::int AS cnt FROM ${table}`);
      const cnt = Number(existingRow?.cnt || 0);
      if (cnt > 0) {
        nonEmptyTables.push({ table, count: cnt });
      }
    }
    if (nonEmptyTables.length > 0) {
      const destLabel = destination?.identity
        ? `${destination.identity.target} (${destination.identity.host}/${liveDbName})`
        : liveDbName || 'target database';
      const summary = nonEmptyTables.map((t) => `${t.table}=${t.count}`).join(', ');
      throw new Error(
        `Refusing migration: destination ${destLabel} already contains existing application data (${summary}). Target must be empty before migration.`
      );
    }

    await targetPg.withTransaction(async (tx) => {
      for (const table of POSTGRES_TABLE_ORDER) {
        const rows = tableRows[table];
        if (!rows || rows.length === 0) continue;

        const pk = TABLE_PK_MAP[table];
        const cols = Object.keys(rows[0]);
        const placeholders = cols.map(() => '?').join(', ');
        const updates = cols
          .filter((c) => c !== pk)
          .map((c) => `${c} = EXCLUDED.${c}`)
          .join(', ');
        const sql = updates
          ? `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT (${pk}) DO UPDATE SET ${updates}`
          : `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT (${pk}) DO NOTHING`;

        for (const row of rows) {
          await tx.run(
            sql,
            cols.map((c) => (row[c] === undefined ? null : row[c]))
          );
        }
      }

      await tx.run(
        `INSERT INTO schema_migrations (id, description, applied_at, metadata_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET applied_at = excluded.applied_at, metadata_json = excluded.metadata_json`,
        [
          'sqlite_import_verified',
          'Verified non-destructive import from SQLite to PostgreSQL.',
          new Date().toISOString(),
          JSON.stringify({
            target: destination?.target || 'custom_pg',
            destinationIdentity: destination?.identity || null,
            sourceCounts,
          }),
        ]
      );
    });

    // Post-migration verification: row counts & referential relationship checks
    const targetCounts = {};
    const countMismatches = [];
    for (const table of POSTGRES_TABLE_ORDER) {
      const r = await targetPg.get(`SELECT COUNT(*)::int AS cnt FROM ${table}`);
      targetCounts[table] = Number(r?.cnt || 0);
      if (targetCounts[table] < sourceCounts[table]) {
        countMismatches.push({ table, source: sourceCounts[table], target: targetCounts[table] });
      }
    }

    const orphanPolicy = await targetPg.get(
      `SELECT COUNT(*)::int AS cnt FROM policy_decisions p LEFT JOIN investigations i ON i.id = p.investigation_id WHERE i.id IS NULL`
    );
    const orphanApprovals = await targetPg.get(
      `SELECT COUNT(*)::int AS cnt FROM approvals a LEFT JOIN action_executions ae ON ae.id = a.action_execution_id WHERE ae.id IS NULL`
    );
    const orphanDeliveries = await targetPg.get(
      `SELECT COUNT(*)::int AS cnt FROM notification_deliveries d LEFT JOIN notifications n ON n.id = d.notification_id WHERE n.id IS NULL`
    );

    const orphanCount =
      Number(orphanPolicy?.cnt || 0) +
      Number(orphanApprovals?.cnt || 0) +
      Number(orphanDeliveries?.cnt || 0);

    const validated = countMismatches.length === 0 && orphanCount === 0;
    return {
      ok: validated,
      dryRun: false,
      sqlitePath,
      destinationIdentity: destination?.identity || {
        target: 'injected',
        database: liveDbName || 'mock',
        credentialsRedacted: true,
      },
      sourceCounts,
      targetCounts,
      countMismatches,
      orphanChecks: {
        policyWithoutInvestigation: Number(orphanPolicy?.cnt || 0),
        approvalsWithoutAction: Number(orphanApprovals?.cnt || 0),
        deliveriesWithoutNotification: Number(orphanDeliveries?.cnt || 0),
      },
    };
  } finally {
    sqlite.close();
    if (ownedPg && targetPg) {
      await targetPg.close();
    }
  }
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const cli = parseMigrationCliArgs(process.argv.slice(2));
  migrateSqliteToPostgres({
    dryRun: cli.dryRun,
    target: cli.target,
    confirm: cli.confirm,
    confirmProduction: cli.confirmProduction,
  })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exit(1);
    })
    .catch((err) => {
      console.error('Migration failed:', err?.message || err);
      process.exit(1);
    });
}
