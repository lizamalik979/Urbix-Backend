/**
 * Read-only health report of the MySQL database: connection and server version, migrations applied and
 * pending, the row count of every table, and the payments ledger (newest first) as the MongoDB version listed it.
 *
 *   npx tsx src/scripts/checkDbStatus.ts                # uses DATABASE_URL from .env
 *   npx tsx src/scripts/checkDbStatus.ts --no-payments  # skip the per-payment list
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desc, getTableName, isTable, sql } from 'drizzle-orm';
import type { MySqlTable } from 'drizzle-orm/mysql-core';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { closeDb, db, pingDb } from '../db/pool.js';
import { MIGRATIONS_FOLDER } from '../db/migrate.js';
import * as schema from '../db/schema/index.js';
import { payments } from '../db/schema/commerce.js';

export interface MigrationStatus {
    /** Migration files in drizzle/. */
    files: number;
    /** Rows in __drizzle_migrations. */
    applied: number;
    /** Files newer than the last applied migration (applied at the next start or `npm run db:migrate`). */
    pending: string[];
    /** Applied files whose content changed since (the migrator records a hash of each file). */
    changed: string[];
}

const rowsOf = <T>(result: unknown): T[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result) as T[];

/** Compares drizzle/ with the migrations the database has recorded. */
export const migrationStatus = async (migrationsFolder: string = MIGRATIONS_FOLDER): Promise<MigrationStatus> => {
    const files = readMigrationFiles({ migrationsFolder });
    const journal = JSON.parse(fs.readFileSync(path.join(migrationsFolder, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] };
    const tagOf = (millis: number) => journal.entries.find((e) => e.when === millis)?.tag ?? String(millis);

    const [exists] = rowsOf<{ n: number }>(
        await db.execute(sql`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '__drizzle_migrations'`),
    );
    const recorded = Number(exists?.n)
        ? rowsOf<{ hash: string; created_at: number | string }>(await db.execute(sql`SELECT hash, created_at FROM __drizzle_migrations`))
        : [];
    const last = recorded.reduce((max, r) => Math.max(max, Number(r.created_at)), -Infinity);
    const byMillis = new Map(recorded.map((r) => [Number(r.created_at), r.hash]));
    return {
        files: files.length,
        applied: recorded.length,
        pending: files.filter((f) => !(f.folderMillis <= last)).map((f) => tagOf(f.folderMillis)),
        changed: files
            .filter((f) => byMillis.has(f.folderMillis) && byMillis.get(f.folderMillis) !== f.hash)
            .map((f) => tagOf(f.folderMillis)),
    };
};

/** Exact row count of every table in the schema, by table name. */
export const tableCounts = async (): Promise<Record<string, number>> => {
    const tables = (Object.values(schema) as unknown[]).filter((value): value is MySqlTable => isTable(value));
    const counts: Record<string, number> = {};
    for (const table of tables.sort((a, b) => getTableName(a).localeCompare(getTableName(b)))) {
        const [row] = await db.select({ n: sql<number>`COUNT(*)` }).from(table);
        counts[getTableName(table)] = Number(row?.n ?? 0);
    }
    return counts;
};

const main = async () => {
    const version = await pingDb();
    console.log(`Connected: ${version}`);

    const migrations = await migrationStatus();
    console.log(`Migrations: ${migrations.applied} applied, ${migrations.files} in drizzle/`);
    if (migrations.pending.length) console.log(`  pending: ${migrations.pending.join(', ')}`);
    if (migrations.changed.length) console.log(`  CHANGED after being applied: ${migrations.changed.join(', ')}`);

    console.log('Rows per table:');
    for (const [table, n] of Object.entries(await tableCounts())) console.log(`  ${table.padEnd(24)} ${n}`);

    if (process.argv.includes('--no-payments')) return;
    const list = await db
        .select({
            _id: payments._id,
            orderId: payments.orderId,
            razorpayOrderId: payments.razorpayOrderId,
            razorpayPaymentId: payments.razorpayPaymentId,
            status: payments.status,
            amount: payments.amount,
            failedAttempts: payments.failedAttempts,
            succeededOnAttempt: payments.succeededOnAttempt,
        })
        .from(payments)
        .orderBy(desc(payments.createdAt), desc(payments._id));
    list.forEach((p, idx) => {
        console.log(`[#${idx + 1}] ID: ${p._id} | Razorpay order: ${p.razorpayOrderId ?? '-'} | Razorpay payment: ${p.razorpayPaymentId ?? '-'} | Status: ${p.status} | Failed attempts: ${p.failedAttempts ?? 0} | Paid on attempt: ${p.succeededOnAttempt ?? '-'} | Amount: ₹${p.amount} | OrderId: ${p.orderId}`);
    });
};

// Run only when executed directly (tests import the functions above)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main()
        .catch((err) => {
            console.error(err);
            process.exitCode = 1;
        })
        .finally(() => closeDb());
}
