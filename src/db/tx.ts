/**
 * Transactions and small helpers around Drizzle results (see docs/DATABASE.md, "Transactions").
 */
import type { MySqlTransaction } from 'drizzle-orm/mysql-core';
import type { MySql2PreparedQueryHKT, MySql2QueryResultHKT } from 'drizzle-orm/mysql2';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import { db, type Db } from './pool.js';
import { isRetryableTxError } from './errors.js';

export type Tx = MySqlTransaction<
    MySql2QueryResultHKT,
    MySql2PreparedQueryHKT,
    Record<string, never>,
    ExtractTablesWithRelations<Record<string, never>>
>;

/** Anything queries can run on: the pool, or an open transaction. Repository functions take one as `exec`. */
export type Executor = Db | Tx;

const MAX_ATTEMPTS = 3;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` in a transaction and commits it; rolls back if `fn` throws. A deadlock or lock-wait timeout rolls
 * the whole transaction back, so it is retried from the start (up to 3 attempts), like MongoDB's
 * withTransaction. `fn` must therefore have no side effects outside the database: no Razorpay, email or
 * FTP calls inside a transaction.
 */
export async function withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return (await db.transaction(async (tx) => fn(tx as unknown as Tx))) as T;
        } catch (err) {
            if (attempt >= MAX_ATTEMPTS || !isRetryableTxError(err)) throw err;
            await sleep(15 * attempt + Math.floor(Math.random() * 25));
        }
    }
}

/** The mysql2 result header of an insert / update / delete. */
interface ResultHeader {
    affectedRows?: number;
    changedRows?: number;
    insertId?: number;
}

const header = (result: unknown): ResultHeader => {
    const first = Array.isArray(result) ? result[0] : result;
    return (first ?? {}) as ResultHeader;
};

/**
 * Rows the statement matched (mysql2 connects with FOUND_ROWS). The equivalent of MongoDB's `matchedCount` for
 * updates and of `deletedCount` for deletes.
 */
export const affectedRows = (result: unknown): number => header(result).affectedRows ?? 0;

/** Rows whose values actually changed: MongoDB's `modifiedCount`. */
export const changedRows = (result: unknown): number => header(result).changedRows ?? 0;
