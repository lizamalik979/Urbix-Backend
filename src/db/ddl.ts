/**
 * Turning the Drizzle schema into SQL: used by the test harness (a fresh database per test file) and by
 * `npm run db:generate` (the committed migrations in /drizzle). drizzle-kit writes CREATE TABLE statements
 * without table options; these helpers add the engine, character set and collation, so tables don't depend on
 * the server's or the database's defaults.
 */
import { DB_COLLATION } from './pool.js';

export const TABLE_OPTIONS = `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=${DB_COLLATION}`;

/** Adds TABLE_OPTIONS to every CREATE TABLE statement in `sql` that has no ENGINE= yet. */
export const withTableOptions = (sql: string): string =>
    sql.replace(/(CREATE TABLE[\s\S]*?\n\));?/g, (statement) => {
        if (/ENGINE\s*=/i.test(statement)) return statement;
        const hasSemicolon = statement.endsWith(';');
        const body = hasSemicolon ? statement.slice(0, -1) : statement;
        return `${body} ${TABLE_OPTIONS}${hasSemicolon ? ';' : ''}`;
    });

/** CREATE statements for the whole schema (tables, indexes, foreign keys, then EXTRA_DDL), in order. */
export const schemaStatements = async (): Promise<string[]> => {
    const { generateMySQLDrizzleJson, generateMySQLMigration } = await import('drizzle-kit/api');
    const schema = await import('./schema/index.js');
    const tables: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(schema)) {
        if (name !== 'EXTRA_DDL' && name !== 'UNIQUE_KEY_FIELDS') tables[name] = value;
    }
    const empty = await generateMySQLDrizzleJson({});
    const current = await generateMySQLDrizzleJson(tables);
    const statements = await generateMySQLMigration(empty, current);
    return [...statements.map(withTableOptions), ...schema.EXTRA_DDL];
};
