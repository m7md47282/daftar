// Explicit operator action. Unknown populated databases are never adopted silently.
// Existing credentials are neither created nor rotated by this command.
import { migrateDatabase, MigrationBlocked } from '../src/db/migrations.ts';
const args = process.argv.slice(2);
if (args.some(a => a!=='--adopt-baseline')) throw new Error('Usage: node server/scripts/migrate.ts [--adopt-baseline]');
try {
  console.log(JSON.stringify(await migrateDatabase(undefined, { adoptBaseline: args.includes('--adopt-baseline') }), null, 2));
} catch (error) {
  if (error instanceof MigrationBlocked) {
    console.error(JSON.stringify({ code: error.code, ...error.report }, null, 2));
    process.exitCode = 1;
  } else throw error;
}
