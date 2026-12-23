/**
 * Applies the migrations in /drizzle to the database in DATABASE_URL (the server also does this at startup).
 *
 *   npm run db:migrate
 */
import 'dotenv/config';
import { closeDb, pingDb } from '../db/pool.js';
import { migrateDatabase } from '../db/migrate.js';

try {
    const version = await pingDb();
    const database = new URL(process.env.DATABASE_URL ?? '').pathname.slice(1);
    console.log(`Migrating ${database} on ${version}…`);
    await migrateDatabase();
    console.log('✅ Schema is up to date');
} catch (err) {
    console.error('💥 Migration failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
} finally {
    await closeDb();
}
