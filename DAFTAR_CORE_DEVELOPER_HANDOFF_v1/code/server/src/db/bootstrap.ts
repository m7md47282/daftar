import { env } from '../env.ts';
import { adminPool } from './pools.ts';
import { migrateDatabase } from './migrations.ts';

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const ident = (s: string) => '"' + s.replaceAll('"', '""') + '"';

// Creates the app role (owns nothing ⇒ row-level security always applies) and, if missing, the database.
export async function ensureDatabase(dbName = env.dbName, opts: { fresh?: boolean } = {}) {
  const admin = adminPool();
  let created = false;
  try {
    const role = await admin.query('select 1 from pg_roles where rolname = $1', [env.pgAppUser]);
    // Existing login credentials belong to the operator; setup never rotates them.
    if (!role.rowCount) await admin.query(`create role ${ident(env.pgAppUser)} login nosuperuser nocreatedb nocreaterole nobypassrls password ${lit(env.pgAppPassword)}`);
    const exists = (await admin.query('select 1 from pg_database where datname = $1', [dbName])).rowCount! > 0;
    if (exists && opts.fresh) await admin.query(`drop database ${ident(dbName)} with (force)`);
    if (!exists || opts.fresh) { await admin.query(`create database ${ident(dbName)}`); created = true; }
  } finally { await admin.end(); }
  const migration = await migrateDatabase(dbName);
  return { created, migration };
}

export async function dropDatabase(dbName: string) {
  const admin = adminPool();
  try { await admin.query(`drop database if exists ${ident(dbName)} with (force)`); } finally { await admin.end(); }
}
