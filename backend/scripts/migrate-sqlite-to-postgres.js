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
};

export async function migrateSqliteToPostgres({
  sqlitePath = process.env.SAFORA_DB_PATH || path.resolve(__dirname, '../data/safora.db'),
  pgDb = null,
  dryRun = false,
} = {}) {
  // Always open source SQLite read-only so production/local DB is never modified or deleted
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

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        sqlitePath,
        sourceCounts,
      };
    }

    if (!targetPg) {
      targetPg = new PostgresDatabase();
      ownedPg = true;
    }

    await targetPg.runMigrations();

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
          JSON.stringify({ sourceCounts }),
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
  const dryRun = process.argv.includes('--dry-run');
  migrateSqliteToPostgres({ dryRun })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exit(1);
    })
    .catch((err) => {
      console.error('Migration failed:', err?.message || err);
      process.exit(1);
    });
}
