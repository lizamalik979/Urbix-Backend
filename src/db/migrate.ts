/**
 * Applies the SQL migrations in /drizzle at startup (Hostinger's Node apps have no separate release step).
 * A MySQL named lock makes concurrent starts wait for each other instead of migrating twice.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/mysql2';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import { getPool } from './pool.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** /drizzle at the project root: ../../drizzle from both src/db (tsx) and dist/db (built). */
export const MIGRATIONS_FOLDER = path.resolve(here, '../../drizzle');

const LOCK_NAME = 'urbix_schema_migrate';
const LOCK_WAIT_SECONDS = 120;

export const migrateDatabase = async (migrationsFolder: string = MIGRATIONS_FOLDER): Promise<void> => {
    const connection = await getPool().promise().getConnection();
    try {
        const [rows] = await connection.query('SELECT GET_LOCK(?, ?) AS got', [LOCK_NAME, LOCK_WAIT_SECONDS]);
        if ((rows as Array<{ got: number | null }>)[0]?.got !== 1) {
            throw new Error(`Timed out after ${LOCK_WAIT_SECONDS}s waiting for another instance to finish migrating`);
        }
        await migrate(drizzle({ client: connection }), { migrationsFolder });
    } finally {
        await connection.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]).catch(() => undefined);
        connection.release();
    }
};
