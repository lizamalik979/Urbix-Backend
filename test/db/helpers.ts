/**
 * Database test harness: each test file gets its own throwaway database, built from the current Drizzle
 * schema (src/db/schema), so test files and parallel agents never share data.
 *
 *   import { useTestDatabase } from './db/helpers.js';
 *   const testDb = useTestDatabase();            // at the top of the test file
 *   test('…', { skip: testDb.skip }, async () => { … uses `db` from src/db/pool.ts … });
 *
 * Needs TEST_DATABASE_URL (a server account allowed to CREATE / DROP DATABASE, e.g.
 * mysql://root:…@127.0.0.1:3306). Without it the tests that pass `skip: testDb.skip` are skipped.
 */
import 'dotenv/config';

/**
 * Tests must never reach the app's real database. Code that queries before useTestDatabase's `before` hook has
 * run would otherwise make the pool from DATABASE_URL. Any such query now fails against a port nothing listens
 * on. dotenv never overrides a variable that is already set, so this stays in place for the whole run.
 */
const REFUSED_DATABASE_URL = 'mysql://tests-must-not-use-DATABASE_URL@127.0.0.1:1/refused';
process.env.DATABASE_URL = REFUSED_DATABASE_URL;
import { after, before } from 'node:test';
import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import { closeDb, DB_COLLATION, initDb } from '../../src/db/pool.js';
import { schemaStatements } from '../../src/db/ddl.js';

export interface TestDatabase {
    /** Why DB tests are skipped (no TEST_DATABASE_URL), or false. Pass as `{ skip: testDb.skip }`. */
    skip: string | false;
    /** The database name, once created. */
    readonly name: string;
    /** Deletes every row of the given tables (children first), for tests that need a clean slate. */
    truncate(...tables: string[]): Promise<void>;
}

const serverUrl = (): string | null => {
    const raw = process.env.TEST_DATABASE_URL?.trim();
    return raw ? raw.replace(/\/+$/, '') : null;
};

let cachedStatements: string[] | null = null;

/** Creates a fresh database before the file's tests and drops it after them. */
export const useTestDatabase = (): TestDatabase => {
    const url = serverUrl();
    const state = {
        skip: url ? (false as const) : 'TEST_DATABASE_URL is not set (see test/db/helpers.ts)',
        name: '',
    };
    let admin: mysql.Connection | null = null;

    before(async () => {
        if (!url) return;
        state.name = `urbix_test_${process.pid}_${randomBytes(3).toString('hex')}`;
        admin = await mysql.createConnection({ uri: url, multipleStatements: false });
        await admin.query(`CREATE DATABASE \`${state.name}\` CHARACTER SET utf8mb4 COLLATE ${DB_COLLATION}`);
        await admin.query(`USE \`${state.name}\``);
        cachedStatements ??= await schemaStatements();
        for (const statement of cachedStatements) await admin.query(statement);
        initDb(`${url}/${state.name}`);
    });

    after(async () => {
        await closeDb();
        if (admin) {
            if (state.name && !process.env.KEEP_TEST_DATABASE) await admin.query(`DROP DATABASE IF EXISTS \`${state.name}\``);
            await admin.end();
        }
    });

    return {
        get skip() {
            return state.skip;
        },
        get name() {
            return state.name;
        },
        async truncate(...tables: string[]) {
            if (!admin) return;
            await admin.query('SET FOREIGN_KEY_CHECKS = 0');
            try {
                for (const table of tables) await admin.query(`DELETE FROM \`${table}\``);
            } finally {
                await admin.query('SET FOREIGN_KEY_CHECKS = 1');
            }
        },
    };
};
