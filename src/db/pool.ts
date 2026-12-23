/**
 * The MySQL / MariaDB connection pool and the Drizzle instance on top of it.
 *
 * `db` is created on first use from DATABASE_URL (or explicitly with initDb, which tests use to point at their
 * own database). Every connection gets the same session settings, so queries behave the same on MariaDB
 * (Hostinger) and MySQL 8: strict mode, ONLY_FULL_GROUP_BY, UTC, utf8mb4 with the table collation.
 */
import mysql, { type Pool, type PoolOptions } from 'mysql2';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';

export type Db = MySql2Database<Record<string, never>>;

/** Connection collation; tables are created with the same one (see ddl.ts). */
export const DB_COLLATION = 'utf8mb4_unicode_520_ci';

const SESSION_SQL =
    "SET SESSION sql_mode = 'STRICT_ALL_TABLES,ONLY_FULL_GROUP_BY,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', time_zone = '+00:00'";

let currentPool: Pool | null = null;
let currentDb: Db | null = null;

/** TLS for the connection: DATABASE_SSL=true verifies the server certificate, =insecure only encrypts. */
const sslOption = (): PoolOptions['ssl'] => {
    const mode = (process.env.DATABASE_SSL || '').trim().toLowerCase();
    if (mode === 'true' || mode === '1' || mode === 'required') return { rejectUnauthorized: true };
    if (mode === 'insecure') return { rejectUnauthorized: false };
    return undefined;
};

export const poolOptions = (url: string): PoolOptions => ({
    uri: url,
    // Shared hosting caps connections per database user (max_user_connections); keep the pool small
    connectionLimit: Math.max(1, Number(process.env.DB_POOL_SIZE) || 5),
    waitForConnections: true,
    queueLimit: 0,
    maxIdle: 2,
    idleTimeout: 30_000,
    connectTimeout: 10_000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
    charset: DB_COLLATION.toUpperCase(),
    timezone: 'Z',
    // SUM()/AVG() come back as DECIMAL: numbers, not strings. BIGINT stays a number while it is safe.
    decimalNumbers: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    ssl: sslOption(),
});

/** Creates the pool (replacing any earlier one) and returns the Drizzle instance. */
export const initDb = (url: string | undefined = process.env.DATABASE_URL): Db => {
    if (!url) throw new Error('DATABASE_URL is not set (mysql://user:password@host:3306/database)');
    if (currentPool) currentPool.end(() => undefined);
    const pool = mysql.createPool(poolOptions(url));
    pool.on('connection', (connection) => {
        connection.query(SESSION_SQL, (err) => {
            if (err) console.error('[db] could not apply session settings:', err.message);
        });
    });
    currentPool = pool;
    currentDb = drizzle({ client: pool }) as unknown as Db;
    return currentDb;
};

const current = (): Db => currentDb ?? initDb();

/** The callback pool (for GET_LOCK and other connection-scoped work). */
export const getPool = (): Pool => {
    current();
    return currentPool as Pool;
};

/**
 * The Drizzle instance. A proxy, so modules can import it before the pool exists; the first query creates the
 * pool from DATABASE_URL unless initDb ran first.
 */
export const db: Db = new Proxy({} as Db, {
    get(_target, prop) {
        const instance = current() as unknown as Record<PropertyKey, unknown>;
        const value = Reflect.get(instance, prop, instance);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(instance) : value;
    },
});

/** Closes the pool (scripts and tests call this so the process can exit). */
export const closeDb = async (): Promise<void> => {
    const pool = currentPool;
    currentPool = null;
    currentDb = null;
    if (pool) await new Promise<void>((resolve) => pool.end(() => resolve()));
};

/** Checks the connection; resolves with the server version, e.g. "10.6.21-MariaDB". */
export const pingDb = async (): Promise<string> => {
    const [rows] = await getPool().promise().query('SELECT VERSION() AS version');
    return String((rows as Array<{ version: string }>)[0]?.version ?? 'unknown');
};
