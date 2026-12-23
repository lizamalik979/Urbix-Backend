/**
 * Recognising MySQL / MariaDB errors. Drizzle wraps driver errors in DrizzleQueryError (message: the SQL and
 * its parameters) with the mysql2 error as `cause`; these helpers look through that wrapping.
 */

export interface DriverError {
    code?: string;
    errno?: number;
    sqlMessage?: string;
    sqlState?: string;
    message?: string;
}

/** The innermost error that carries a MySQL error code, or null. */
export const driverError = (err: unknown): DriverError | null => {
    let current: unknown = err;
    for (let depth = 0; current && depth < 5; depth++) {
        const e = current as DriverError & { cause?: unknown };
        if (typeof e.errno === 'number' || (typeof e.code === 'string' && /^(ER_|E[A-Z]+|PROTOCOL_)/.test(e.code))) return e;
        current = e.cause;
    }
    return null;
};

/** The SQL text of a failed Drizzle query, without its parameters (which may hold personal data). */
export const failedQuery = (err: unknown): string | null => {
    const q = (err as { query?: unknown })?.query;
    return typeof q === 'string' ? q : null;
};

const ER_DUP_ENTRY = 1062;
const ER_LOCK_WAIT_TIMEOUT = 1205;
const ER_LOCK_DEADLOCK = 1213;

/** The unique key a duplicate-entry error was raised on (MariaDB: `uniq_x`, MySQL 8: `table.uniq_x`), or null. */
export const duplicateKeyName = (err: unknown): string | null => {
    const e = driverError(err);
    if (!e || e.errno !== ER_DUP_ENTRY) return null;
    const match = /for key '([^']+)'/.exec(e.sqlMessage || e.message || '');
    if (!match) return '';
    const key = match[1];
    return key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
};

/**
 * MySQL's duplicate-entry error (1062), MongoDB's E11000. With `key`, only when that unique key fired, e.g.
 * isDuplicateKey(err, 'uniq_orders_idempotency_key'). `PRIMARY` is the primary key.
 */
export const isDuplicateKey = (err: unknown, key?: string): boolean => {
    const name = duplicateKeyName(err);
    if (name === null) return false;
    return key === undefined || name === key;
};

/** Deadlock or lock-wait timeout: the transaction was rolled back and can be retried. */
export const isRetryableTxError = (err: unknown): boolean => {
    const e = driverError(err);
    return !!e && (e.errno === ER_LOCK_DEADLOCK || e.errno === ER_LOCK_WAIT_TIMEOUT || e.code === 'ER_LOCK_DEADLOCK' || e.code === 'ER_LOCK_WAIT_TIMEOUT');
};

const UNAVAILABLE_CODES = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'PROTOCOL_CONNECTION_LOST',
    'PROTOCOL_SEQUENCE_TIMEOUT',
    'ER_CON_COUNT_ERROR', // 1040 too many connections
    'ER_USER_LIMIT_REACHED', // 1226 max_user_connections / max_questions on shared hosting
    'ER_TOO_MANY_USER_CONNECTIONS', // 1203
    'ER_ACCESS_DENIED_ERROR', // 1045 wrong DATABASE_URL credentials
    'ER_BAD_DB_ERROR', // 1049 unknown database
    'ER_SERVER_SHUTDOWN',
]);

/** The database can't be reached or refuses connections: answer 503, not 500. */
export const isDbUnavailable = (err: unknown): boolean => {
    const e = driverError(err);
    if (!e) return false;
    if (e.code && UNAVAILABLE_CODES.has(e.code)) return true;
    return e.errno === 1040 || e.errno === 1226 || e.errno === 1203 || e.errno === 1045 || e.errno === 1049;
};
