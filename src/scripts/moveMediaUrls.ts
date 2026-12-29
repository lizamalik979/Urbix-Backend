/**
 * Moves saved image links to the current media host: replaces the old base URL with MEDIA_PUBLIC_URL in every
 * text and JSON column of the database in DATABASE_URL. Run it after changing MEDIA_PUBLIC_URL, once the files
 * are served from the new address. Lists what would change by default; only writes with --apply.
 *
 *   npx tsx src/scripts/moveMediaUrls.ts --from=https://old.example.com/uploads/products
 *   npx tsx src/scripts/moveMediaUrls.ts --from=https://old.example.com/uploads/products --apply
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { closeDb, db } from '../db/pool.js';

const rowsOf = <T>(result: unknown): T[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result) as T[];
const baseUrl = (value: string | undefined): string => (value ?? '').trim().replace(/\/+$/, '');

const run = async (): Promise<void> => {
    const apply = process.argv.includes('--apply');
    const from = baseUrl(process.argv.find((arg) => arg.startsWith('--from='))?.slice('--from='.length));
    const to = baseUrl(process.env.MEDIA_PUBLIC_URL);
    if (!/^https?:\/\/[^/]+/.test(from)) throw new Error('Pass the old base URL: --from=https://old-host/uploads/products');
    if (!/^https?:\/\/[^/]+/.test(to)) throw new Error('MEDIA_PUBLIC_URL is not set');
    if (from === to) throw new Error('--from is the same as MEDIA_PUBLIC_URL');
    // The trailing slash keeps e.g. /uploads/products-old from matching.
    const oldPrefix = `${from}/`;
    const newPrefix = `${to}/`;
    // Links already on the new address would match too, and gain the extra path again on every run.
    if (newPrefix.startsWith(oldPrefix)) throw new Error('MEDIA_PUBLIC_URL is inside --from, so links that are already correct would be changed again');

    const columns = rowsOf<{ t: string; c: string }>(
        await db.execute(sql`
            SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c
            FROM information_schema.COLUMNS c
            JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
            WHERE c.TABLE_SCHEMA = DATABASE() AND tb.TABLE_TYPE = 'BASE TABLE'
              AND c.DATA_TYPE IN ('varchar', 'char', 'tinytext', 'text', 'mediumtext', 'longtext', 'json')
              AND c.EXTRA NOT LIKE '%GENERATED%'
            ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`),
    );

    console.log(`${apply ? 'Replacing' : 'Would replace'} ${oldPrefix}\n${apply ? 'with' : 'with '} ${newPrefix}\n`);
    let total = 0;
    await db.transaction(async (tx) => {
        for (const { t, c } of columns) {
            const table = sql.identifier(t);
            const column = sql.identifier(c);
            const [found] = rowsOf<{ n: number | string }>(
                await tx.execute(sql`SELECT COUNT(*) AS n FROM ${table} WHERE LOCATE(${oldPrefix}, ${column}) > 0`),
            );
            const count = Number(found?.n ?? 0);
            if (!count) continue;
            total += count;
            console.log(`${t}.${c}: ${count} row(s)`);
            if (apply) {
                await tx.execute(
                    sql`UPDATE ${table} SET ${column} = REPLACE(${column}, ${oldPrefix}, ${newPrefix}) WHERE LOCATE(${oldPrefix}, ${column}) > 0`,
                );
            }
        }
    });
    console.log(`\n${total} value(s) ${apply ? 'updated.' : 'would change. Nothing was written; add --apply to update them.'}`);
};

try {
    await run();
} catch (err) {
    console.error(err);
    process.exitCode = 1;
} finally {
    await closeDb();
}
