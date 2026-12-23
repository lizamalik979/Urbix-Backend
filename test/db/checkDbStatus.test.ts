/**
 * scripts/checkDbStatus.ts: the migration status and per-table row counts it reports.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { users } from '../../src/db/schema/users.js';
import { MIGRATIONS_FOLDER } from '../../src/db/migrate.js';
import { migrationStatus, tableCounts } from '../../src/scripts/checkDbStatus.js';

const testDb = useTestDatabase();
const opts = { skip: testDb.skip };

test('migrations: none recorded, then all applied, then one changed after being applied', opts, async () => {
    const files = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
    // Test databases are built from the schema, not by the migrator: nothing is recorded
    const before = await migrationStatus();
    assert.equal(before.files, files.length);
    assert.equal(before.applied, 0);
    assert.equal(before.pending.length, files.length);
    assert.ok(before.pending.includes('0000_init'));

    // The migrator's own bookkeeping table
    await db.execute(sql`CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at BIGINT)`);
    for (const f of files) await db.execute(sql`INSERT INTO __drizzle_migrations (hash, created_at) VALUES (${f.hash}, ${f.folderMillis})`);
    assert.deepEqual(await migrationStatus(), { files: files.length, applied: files.length, pending: [], changed: [] });

    await db.execute(sql`UPDATE __drizzle_migrations SET hash = 'edited' WHERE created_at = ${files[0].folderMillis}`);
    assert.deepEqual((await migrationStatus()).changed, ['0000_init']);
});

test('row counts cover every table', opts, async () => {
    await db.insert(users).values([{ _id: newId(), name: 'A', email: 'a@example.com' }, { _id: newId(), name: 'B', email: 'b@example.com' }]);
    const counts = await tableCounts();
    for (const table of ['users', 'products', 'orders', 'order_items', 'payments', 'reviews', 'otps', 'job_locks', 'rate_limits']) {
        assert.ok(table in counts, `${table} is listed`);
    }
    assert.equal(counts.users, 2);
    assert.equal(counts.orders, 0);
});
