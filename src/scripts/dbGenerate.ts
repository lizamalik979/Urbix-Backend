/**
 * Generates a migration from the Drizzle schema (src/db/schema) into /drizzle, then finishes what drizzle-kit
 * can't express: table options (engine, character set, collation) on every CREATE TABLE, and the EXTRA_DDL
 * statements (FULLTEXT indexes, ...) that no migration contains yet. See src/db/ddl.ts.
 *
 *   npm run db:generate -- --name add_coupons
 *
 * Only edit a migration before it has been applied anywhere: the migrator records a hash of each file.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { withTableOptions } from '../db/ddl.js';
import { MIGRATIONS_FOLDER } from '../db/migrate.js';
import { EXTRA_DDL } from '../db/schema/index.js';

const BREAKPOINT = '--> statement-breakpoint';

const generated = spawnSync('npx', ['drizzle-kit', 'generate', ...process.argv.slice(2)], { stdio: 'inherit' });
if (generated.status !== 0) process.exit(generated.status ?? 1);

const files = fs
    .readdirSync(MIGRATIONS_FOLDER)
    .filter((name) => name.endsWith('.sql'))
    .sort();
if (files.length === 0) process.exit(0);

for (const name of files) {
    const file = path.join(MIGRATIONS_FOLDER, name);
    const sql = fs.readFileSync(file, 'utf8');
    const finished = withTableOptions(sql);
    if (finished !== sql) {
        fs.writeFileSync(file, finished);
        console.log(`[db:generate] table options added to ${name}`);
    }
}

const everything = files.map((name) => fs.readFileSync(path.join(MIGRATIONS_FOLDER, name), 'utf8')).join('\n');
const missing = EXTRA_DDL.filter((statement) => !everything.includes(statement));
if (missing.length > 0) {
    const newest = path.join(MIGRATIONS_FOLDER, files[files.length - 1]);
    const sql = fs.readFileSync(newest, 'utf8').replace(/\s+$/, '');
    const body = sql ? `${sql}\n${BREAKPOINT}\n` : '';
    fs.writeFileSync(newest, `${body}${missing.map((s) => `${s};`).join(`\n${BREAKPOINT}\n`)}\n`);
    console.log(`[db:generate] ${missing.length} EXTRA_DDL statement(s) added to ${files[files.length - 1]}`);
}
