/**
 * The committed migrations in /drizzle build exactly the schema in src/db/schema (what the test harness
 * builds), and applying them again changes nothing. Fails when the schema changed without `npm run db:generate`.
 */
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { schemaStatements } from '../../src/db/ddl.js';
import { MIGRATIONS_FOLDER, migrateDatabase } from '../../src/db/migrate.js';
import { closeDb, DB_COLLATION, initDb } from '../../src/db/pool.js';

const url = process.env.TEST_DATABASE_URL?.trim().replace(/\/+$/, '');

test('migrations build the same tables as the Drizzle schema', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, async () => {
    const admin = await mysql.createConnection({ uri: url });
    const suffix = `${process.pid}_${randomBytes(3).toString('hex')}`;
    const migrated = `urbix_test_mig_${suffix}`;
    const expected = `urbix_test_schema_${suffix}`;
    try {
        for (const name of [migrated, expected]) {
            await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE ${DB_COLLATION}`);
        }

        initDb(`${url}/${migrated}`);
        await migrateDatabase();
        await migrateDatabase(); // a second run must be a no-op
        await closeDb();

        await admin.query(`USE \`${expected}\``);
        for (const statement of await schemaStatements()) await admin.query(statement);

        const tablesOf = async (database: string): Promise<string[]> => {
            const [rows] = await admin.query(
                'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name',
                [database],
            );
            return (rows as Array<{ name: string }>).map((r) => r.name).filter((name) => name !== '__drizzle_migrations');
        };
        const tables = await tablesOf(expected);
        assert.deepEqual(await tablesOf(migrated), tables);

        for (const table of tables) {
            const [[a]] = (await admin.query(`SHOW CREATE TABLE \`${migrated}\`.\`${table}\``)) as unknown as [[Record<string, string>]];
            const [[b]] = (await admin.query(`SHOW CREATE TABLE \`${expected}\`.\`${table}\``)) as unknown as [[Record<string, string>]];
            assert.equal(a['Create Table'], b['Create Table'], `${table} differs: run npm run db:generate`);
        }

        const [[recorded]] = (await admin.query(`SELECT COUNT(*) AS n FROM \`${migrated}\`.__drizzle_migrations`)) as unknown as [[{ n: number }]];
        const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')) as { entries: unknown[] };
        assert.equal(Number(recorded.n), journal.entries.length, 'each migration is recorded once');
    } finally {
        await closeDb();
        for (const name of [migrated, expected]) await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
        await admin.end();
    }
});
