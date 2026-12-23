/**
 * Copies the store's data from MongoDB (MONGODB_URI) into MySQL (DATABASE_URL). MongoDB is only read.
 *
 *   npm run db:copy -- --dry-run            # read and transform everything, report problems, write nothing
 *   npm run db:copy                         # copy into an empty MySQL database
 *   npm run db:copy -- --replace            # wipe the store tables first (repeatable rehearsals)
 *   npm run db:copy -- --only users,products
 *   npm run db:copy -- --replace --remote srv2219.hstgr.io   # required when DATABASE_URL isn't on this machine
 *
 * Steps: (1) the whole copy runs once without writing; any 'error' issue stops here, before MySQL is touched.
 * (2) The schema is brought up to date (migrations in /drizzle). (3) Each area is copied in one transaction:
 * its tables are emptied (--replace) and filled, or nothing changes. (4) Every table's row count and each
 * area's own checks are compared with MongoDB.
 *
 * Exit code: 0 copied and verified, 1 problems found (nothing written, or a check failed), 2 the copy couldn't run.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { sql } from 'drizzle-orm';
import { AREAS, NOT_COPIED } from '../db/copy/index.js';
import { IssueLog, RowWriter, tableName, type Check, type CopyArea, type Issue, type SourceDb } from '../db/copy/framework.js';
import { closeDb, db, pingDb } from '../db/pool.js';
import { migrateDatabase } from '../db/migrate.js';
import { withTransaction } from '../db/tx.js';

const SHOWN_ISSUES = 30;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const replace = args.includes('--replace');
const remoteArg = args.indexOf('--remote');
const allowedRemote = remoteArg === -1 ? null : (args[remoteArg + 1] ?? '').trim().toLowerCase();
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const onlyArg = args.indexOf('--only');
const only = onlyArg === -1 ? null : (args[onlyArg + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const connectionStringFor = (uri: string, dbName: string): string => {
    const [base, query] = uri.split('?');
    const cleanBase = base.replace(/\/+$/, '');
    const withDb = cleanBase.endsWith(`/${dbName}`) ? cleanBase : `${cleanBase}/${dbName}`;
    return query ? `${withDb}?${query}` : withDb;
};

const mongoSource = (): SourceDb => {
    const mdb = mongoose.connection.db!;
    return {
        async *documents(collection) {
            for await (const doc of mdb.collection(collection).find({}).sort({ _id: 1 }).batchSize(500)) {
                yield doc as Record<string, unknown>;
            }
        },
        count: (collection) => mdb.collection(collection).countDocuments(),
    };
};

const printIssues = (title: string, issues: Issue[]): void => {
    if (issues.length === 0) return;
    console.log(`\n${title}: ${issues.length}`);
    const byKind = new Map<string, Issue[]>();
    for (const issue of issues) {
        const kind = `${issue.table}: ${issue.message.replace(/"[^"]*"/g, '"…"').replace(/\d+ characters/, 'N characters')}`;
        byKind.set(kind, [...(byKind.get(kind) ?? []), issue]);
    }
    let shown = 0;
    for (const [kind, list] of byKind) {
        if (shown++ >= SHOWN_ISSUES) {
            console.log(`  … and ${byKind.size - SHOWN_ISSUES} more kinds`);
            break;
        }
        console.log(`  ${list.length}× ${kind}`);
        for (const issue of list.slice(0, 3)) console.log(`      ${issue.at}: ${issue.message}`);
    }
};

const run = async (): Promise<number> => {
    const areas: readonly CopyArea[] = only ? AREAS.filter((a) => only.includes(a.name)) : AREAS;
    if (only && areas.length !== only.length) {
        throw new Error(`Unknown area(s): ${only.filter((n) => !AREAS.some((a) => a.name === n)).join(', ')}. Areas: ${AREAS.map((a) => a.name).join(', ')}`);
    }

    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    const mongoDbName = process.env.DB_NAME || 'ecommerceDB';
    await mongoose.connect(connectionStringFor(uri, mongoDbName), { serverSelectionTimeoutMS: 8000 });
    const source = mongoSource();

    // Collections nobody copies (other than the deliberately skipped ones) would be lost at the cutover
    const all = (await mongoose.connection.db!.listCollections({ type: 'collection' }, { nameOnly: true }).toArray())
        .map((c) => c.name)
        .filter((n) => !n.startsWith('system.'));
    const read = new Set(AREAS.flatMap((a) => a.collections));
    const unread = all.filter((n) => !read.has(n) && !NOT_COPIED.includes(n));
    if (unread.length > 0) console.log(`⚠️  Collections no area copies: ${unread.join(', ')}`);

    // (1) Transform everything without writing
    console.log(`Reading MongoDB ${mongoDbName}${dryRun ? ' (dry run: nothing is written)' : ''}…`);
    const planned = new Map<string, Record<string, number>>();
    const allIssues: Issue[] = [];
    for (const area of areas) {
        const writer = new RowWriter(null);
        const issues = new IssueLog();
        await area.copy({ source, writer, issues });
        await writer.flush();
        planned.set(area.name, writer.counts());
        allIssues.push(...issues.issues);
        const rows = Object.entries(writer.counts()).map(([t, n]) => `${t} ${n}`).join(', ');
        console.log(`  ${area.name}: ${rows || 'no rows'}`);
    }
    const errors = allIssues.filter((i) => i.level === 'error');
    printIssues('Cleaned up on the way (lossless)', allIssues.filter((i) => i.level === 'fixed'));
    printIssues('❌ Problems that stop the copy', errors);
    if (errors.length > 0) {
        console.log('\nNothing was written to MySQL. Fix these in MongoDB (or the transform) and run again.');
        return 1;
    }
    if (dryRun) {
        console.log('\n✅ Dry run: every document can be copied.');
        return 0;
    }

    // (2) Schema. A remote database is only written when its host is named on the command line, so a changed
    // DATABASE_URL can't send a --replace to the wrong server.
    const target = new URL(process.env.DATABASE_URL ?? '');
    const host = target.hostname.toLowerCase();
    if (!LOCAL_HOSTS.has(host) && allowedRemote !== host) {
        throw new Error(
            `DATABASE_URL points to ${host} (database ${target.pathname.slice(1)}), not this machine. ` +
            `Nothing was written. To copy there, run again with --remote ${host}`
        );
    }
    console.log(`\nWriting to MySQL ${target.pathname.slice(1)} on ${target.hostname} (${await pingDb()})…`);
    await migrateDatabase();

    if (!replace) {
        for (const area of areas) {
            for (const table of area.tables) {
                const [rows] = (await db.execute(sql.raw(`SELECT 1 FROM \`${tableName(table)}\` LIMIT 1`))) as unknown as [unknown[]];
                if (rows.length > 0) {
                    throw new Error(`${tableName(table)} already has rows: run with --replace to wipe the store tables and copy again`);
                }
            }
        }
    }

    // (3) Copy, one transaction per area
    const written = new Map<string, number>();
    for (const area of areas) {
        const started = Date.now();
        const counts = await withTransaction(async (tx) => {
            for (const table of [...area.tables].reverse()) await tx.execute(sql.raw(`DELETE FROM \`${tableName(table)}\``));
            const writer = new RowWriter(tx);
            const issues = new IssueLog();
            await area.copy({ source, writer, issues });
            await writer.flush();
            if (issues.errors().length > 0) throw new Error(`${area.name}: data changed since the dry run (${issues.errors()[0].message})`);
            return writer.counts();
        });
        for (const [t, n] of Object.entries(counts)) written.set(t, n);
        console.log(`  ${area.name}: copied in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    }

    // (4) Verify
    const checks: Array<Check & { area: string }> = [];
    for (const area of areas) {
        for (const table of area.tables) {
            const name = tableName(table);
            const [rows] = (await db.execute(sql.raw(`SELECT COUNT(*) AS n FROM \`${name}\``))) as unknown as [Array<{ n: number }>];
            checks.push({ area: area.name, name: `${name} rows`, expected: written.get(name) ?? 0, actual: Number(rows[0].n) });
        }
        for (const check of await area.verify({ source, exec: db })) checks.push({ area: area.name, ...check });
    }
    const failed = checks.filter((c) => String(c.expected) !== String(c.actual));
    console.log('\nChecks:');
    for (const c of checks) {
        const ok = String(c.expected) === String(c.actual);
        console.log(`  ${ok ? '✅' : '❌'} ${c.area.padEnd(9)} ${c.name.padEnd(48)} ${ok ? c.actual : `expected ${c.expected}, got ${c.actual}`}`);
    }
    console.log(failed.length === 0 ? `\n✅ Copied and verified: ${checks.length} checks passed.` : `\n❌ ${failed.length} check(s) failed.`);
    return failed.length === 0 ? 0 : 1;
};

run()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((err: unknown) => {
        console.error('💥 The copy failed:', err instanceof Error ? err.message : err);
        process.exitCode = 2;
    })
    .finally(async () => {
        await mongoose.disconnect().catch(() => undefined);
        await closeDb().catch(() => undefined);
    });
