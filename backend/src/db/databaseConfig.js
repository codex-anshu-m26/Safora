import { PostgresDatabase } from './postgresAdapter.js';
import { SqliteDatabase } from './sqliteAdapter.js';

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

let _runtimeDb = null;

/**
 * Lazily selects and returns the active runtime database adapter based on DB_DRIVER.
 * Never opens or initializes SQLite when DB_DRIVER=postgres.
 */
export function getRuntimeDatabase({
  driver = null,
  sqlitePath = null,
  connectionString = null,
  fresh = false,
} = {}) {
  const cfg = getDatabaseConfig();
  const selectedDriver = driver ? (String(driver).trim().toLowerCase() === 'postgres' ? 'postgres' : 'sqlite') : cfg.driver;

  if (!fresh && _runtimeDb && _runtimeDb.driver === selectedDriver) {
    return _runtimeDb;
  }

  const instance =
    selectedDriver === 'postgres'
      ? new PostgresDatabase({ connectionString: connectionString ?? process.env.DATABASE_URL?.trim() })
      : new SqliteDatabase({ dbPath: sqlitePath ?? (process.env.SAFORA_DB_PATH?.trim() || undefined) });

  if (!fresh) {
    _runtimeDb = instance;
  }
  return instance;
}

/**
 * Normalizes a runtime database dependency so services work seamlessly with
 * PostgresDatabase, SqliteDatabase, or legacy raw DatabaseSync handles in tests.
 */
export function resolveAsyncDatabase(db = null) {
  if (!db) {
    return getRuntimeDatabase();
  }
  if (
    typeof db.get === 'function' &&
    typeof db.all === 'function' &&
    typeof db.run === 'function' &&
    typeof db.withTransaction === 'function'
  ) {
    return db;
  }
  return new SqliteDatabase({ db });
}

export async function closeRuntimeDatabase() {
  if (_runtimeDb) {
    const db = _runtimeDb;
    _runtimeDb = null;
    await db.close();
  }
}

/**
 * Prevents switching production onto an unconfigured or unverified empty PostgreSQL database.
 * Accepts either a pre-created PostgresDatabase instance or a factory function.
 */
export async function verifyDatabaseStartupGuard(
  pgOrFactory = (url) => new PostgresDatabase({ connectionString: url })
) {
  const cfg = getDatabaseConfig();
  if (cfg.driver !== 'postgres') {
    return { ok: true, driver: 'sqlite', sqlitePath: cfg.sqlitePath };
  }
  if (!cfg.postgresConfigured) {
    throw new Error('DB_DRIVER=postgres requires DATABASE_URL to be configured.');
  }

  const isExternalInstance =
    pgOrFactory && typeof pgOrFactory !== 'function' && typeof pgOrFactory.verifyMigrationReadiness === 'function';
  const pgDb = isExternalInstance ? pgOrFactory : pgOrFactory(process.env.DATABASE_URL.trim());

  try {
    const check = await pgDb.verifyMigrationReadiness({ allowEmpty: cfg.allowEmptyPg });
    if (!check.ready) {
      throw new Error(check.reason);
    }
    return { ok: true, driver: 'postgres', ...check };
  } finally {
    if (!isExternalInstance && pgDb?.close) {
      await pgDb.close();
    }
  }
}
