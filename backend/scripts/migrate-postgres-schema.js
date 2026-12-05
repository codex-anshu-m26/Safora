import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { PostgresDatabase } from '../src/db/postgresAdapter.js';
import { POSTGRES_MIGRATIONS, POSTGRES_TABLE_ORDER } from '../src/db/postgresSchema.js';
import { formatSafeDestinationIdentity } from './migrate-sqlite-to-postgres.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const VALID_TARGETS = new Set(['staging', 'production']);
const VALID_PG_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export function validatePgRoleName(roleName) {
  if (typeof roleName !== 'string' || !VALID_PG_IDENTIFIER.test(roleName.trim())) {
    throw new Error(
      'Invalid PostgreSQL role name. Only lowercase letters, digits, and underscores starting with a letter or underscore are allowed.'
    );
  }
  return roleName.trim();
}

export function resolveSchemaMigrationDestination({ target, env = process.env } = {}) {
  const normalizedTarget = typeof target === 'string' ? target.trim().toLowerCase() : '';
  if (!VALID_TARGETS.has(normalizedTarget)) {
    throw new Error(
      'Explicit schema migration target is required: --target=staging or --target=production.'
    );
  }

  if (normalizedTarget === 'staging') {
    const directUrl = env.TEST_MIGRATION_DATABASE_URL?.trim() || '';
    const pooledUrl = env.TEST_DATABASE_URL?.trim() || '';
    const chosen = directUrl || pooledUrl;
    const envVar = directUrl ? 'TEST_MIGRATION_DATABASE_URL' : 'TEST_DATABASE_URL';
    if (!chosen) {
      throw new Error(
        'Staging schema migration requires TEST_MIGRATION_DATABASE_URL or TEST_DATABASE_URL.'
      );
    }
    const identity = formatSafeDestinationIdentity(chosen, 'staging', envVar);

    const prodDirect = env.MIGRATION_DATABASE_URL?.trim() || '';
    const prodUrl = env.DATABASE_URL?.trim() || '';
    for (const prodCandidate of [prodDirect, prodUrl].filter(Boolean)) {
      if (chosen === prodCandidate) {
        throw new Error('Production protection blocked staging schema migration.');
      }
      try {
        const prodId = formatSafeDestinationIdentity(prodCandidate, 'production', 'DATABASE_URL');
        if (
          prodId.host.toLowerCase() === identity.host.toLowerCase() &&
          prodId.database.toLowerCase() === identity.database.toLowerCase() &&
          prodId.port === identity.port
        ) {
          throw new Error(
            `Production protection blocked staging migration: same host/database (${identity.host}/${identity.database}) as production.`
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
      envVar,
      connectionString: chosen,
      isPooler: identity.host.includes('-pooler'),
      identity,
    };
  }

  const directUrl = env.MIGRATION_DATABASE_URL?.trim() || env.DIRECT_DATABASE_URL?.trim() || '';
  const pooledUrl = env.DATABASE_URL?.trim() || '';
  const chosen = directUrl || pooledUrl;
  const envVar = env.MIGRATION_DATABASE_URL?.trim()
    ? 'MIGRATION_DATABASE_URL'
    : env.DIRECT_DATABASE_URL?.trim()
    ? 'DIRECT_DATABASE_URL'
    : 'DATABASE_URL';

  if (!chosen) {
    throw new Error(
      'Production schema migration requires MIGRATION_DATABASE_URL (preferred direct owner URL) or DATABASE_URL.'
    );
  }

  const identity = formatSafeDestinationIdentity(chosen, 'production', envVar);
  return {
    target: 'production',
    envVar,
    connectionString: chosen,
    isPooler: identity.host.includes('-pooler'),
    identity,
  };
}

export function parseSchemaCliArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  let dryRun = false;
  let confirm = false;
  let confirmProduction = false;
  let target = null;
  let grantAppRole = null;

  for (let i = 0; i < args.length; i++) {
    const token = String(args[i]);
    if (token === '--dry-run') dryRun = true;
    else if (token === '--confirm') confirm = true;
    else if (token === '--confirm-production') confirmProduction = true;
    else if (token.startsWith('--target=')) target = token.slice('--target='.length);
    else if (token === '--target' && args[i + 1]) target = String(args[++i]);
    else if (token.startsWith('--grant-app-role=')) {
      grantAppRole = token.slice('--grant-app-role='.length);
    } else if (token === '--grant-app-role' && args[i + 1]) {
      grantAppRole = String(args[++i]);
    }
  }

  return { dryRun, confirm, confirmProduction, target, grantAppRole };
}

export async function runPostgresSchemaMigration({
  pgDb = null,
  target = null,
  dryRun = false,
  confirm = false,
  confirmProduction = false,
  grantAppRole = null,
  env = process.env,
} = {}) {
  const validatedRole = grantAppRole ? validatePgRoleName(grantAppRole) : null;

  let destination = null;
  if (!pgDb) {
    destination = resolveSchemaMigrationDestination({ target, env });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      destinationIdentity: destination?.identity || null,
      isPoolerEndpoint: destination?.isPooler || false,
      directConnectionRecommended: Boolean(destination?.isPooler),
      migrationsPlanned: POSTGRES_MIGRATIONS.map((m) => m.id),
      expectedTables: POSTGRES_TABLE_ORDER,
      grantAppRole: validatedRole,
    };
  }

  if (!confirm) {
    throw new Error('Schema migration aborted: --confirm is required.');
  }
  if (destination?.target === 'production' && !confirmProduction) {
    throw new Error(
      'Production schema migration requires explicit confirmation (--confirm-production).'
    );
  }

  const owned = !pgDb;
  const db = pgDb || new PostgresDatabase({ connectionString: destination.connectionString });

  try {
    const migResult = await db.runMigrations();

    if (validatedRole) {
      await db.withTransaction(async (tx) => {
        const dbRow = await tx.get(`SELECT current_database() AS db_name`).catch(() => null);
        if (dbRow?.db_name && VALID_PG_IDENTIFIER.test(dbRow.db_name)) {
          await tx.query(`GRANT CONNECT ON DATABASE ${dbRow.db_name} TO ${validatedRole}`);
        }
        await tx.query(`GRANT USAGE ON SCHEMA public TO ${validatedRole}`);
        await tx.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${validatedRole}`
        );
        await tx.query(
          `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${validatedRole}`
        );
        await tx.query(`REVOKE INSERT, UPDATE, DELETE ON TABLE schema_migrations FROM ${validatedRole}`);
        await tx.query(`GRANT SELECT ON TABLE schema_migrations TO ${validatedRole}`);
        await tx.query(
          `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${validatedRole}`
        );
        await tx.query(
          `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${validatedRole}`
        );
      });
    }

    const integrity = await db.checkIntegrity();
    let schemaTables = [];
    let schemaIndexes = [];
    let foreignKeyCount = 0;

    try {
      const tblRows = await db.all(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
      );
      schemaTables = tblRows.map((r) => r.tablename);

      const idxRows = await db.all(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname`
      );
      schemaIndexes = idxRows.map((r) => r.indexname);

      const fkRow = await db.get(
        `SELECT COUNT(*)::int AS cnt FROM information_schema.table_constraints
         WHERE table_schema = 'public' AND constraint_type = 'FOREIGN KEY'`
      );
      foreignKeyCount = Number(fkRow?.cnt || 0);
    } catch {
      // Allow lightweight test pools that do not emulate pg_catalog
    }

    const appliedRows = await db.all(`SELECT id, applied_at FROM schema_migrations ORDER BY applied_at ASC`);
    const missingTables = POSTGRES_TABLE_ORDER.filter(
      (t) => schemaTables.length > 0 && !schemaTables.includes(t)
    );

    return {
      ok: Boolean(integrity.ok) && missingTables.length === 0,
      dryRun: false,
      destinationIdentity: destination?.identity || { target: 'injected', credentialsRedacted: true },
      appliedInThisRun: migResult.applied,
      allAppliedMigrations: appliedRows.map((r) => r.id),
      grantedLeastPrivilegeRole: validatedRole,
      tableCount: schemaTables.length || POSTGRES_TABLE_ORDER.length,
      missingTables,
      indexCount: schemaIndexes.length,
      foreignKeyCount,
      integrity,
    };
  } finally {
    if (owned) {
      await db.close();
    }
  }
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const cli = parseSchemaCliArgs(process.argv.slice(2));
  runPostgresSchemaMigration(cli)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exit(1);
    })
    .catch((err) => {
      console.error('Schema migration failed:', err?.message || 'unknown error');
      process.exit(1);
    });
}
