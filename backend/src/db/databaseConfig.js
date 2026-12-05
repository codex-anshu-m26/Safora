import { PostgresDatabase } from './postgresAdapter.js';

export function getDatabaseConfig() {
  const driver = (process.env.DB_DRIVER || 'sqlite').trim().toLowerCase();
  const sqlitePath = process.env.SAFORA_DB_PATH?.trim() || 'backend/data/safora.db';
  const databaseUrl = process.env.DATABASE_URL?.trim() || '';
  const allowEmptyPg = process.env.SAFORA_ALLOW_EMPTY_PG === 'true';

  return {
    driver: driver === 'postgres' ? 'postgres' : 'sqlite',
    sqlitePath,
    postgresConfigured: Boolean(databaseUrl),
    allowEmptyPg,
  };
}

/**
 * Prevents switching production onto an unconfigured or unverified empty PostgreSQL database.
 */
export async function verifyDatabaseStartupGuard(pgFactory = (url) => new PostgresDatabase({ connectionString: url })) {
  const cfg = getDatabaseConfig();
  if (cfg.driver !== 'postgres') {
    return { ok: true, driver: 'sqlite', sqlitePath: cfg.sqlitePath };
  }
  if (!cfg.postgresConfigured) {
    throw new Error('DB_DRIVER=postgres requires DATABASE_URL to be configured.');
  }

  const pgDb = pgFactory(process.env.DATABASE_URL.trim());
  try {
    const check = await pgDb.verifyMigrationReadiness({ allowEmpty: cfg.allowEmptyPg });
    if (!check.ready) {
      throw new Error(check.reason);
    }
    return { ok: true, driver: 'postgres', ...check };
  } finally {
    await pgDb.close();
  }
}
