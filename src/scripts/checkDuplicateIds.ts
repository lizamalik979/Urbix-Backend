/**
 * Read-only check before moving to SQL, where every table keeps MongoDB-style IDs as a CHAR(24) primary key.
 * It writes nothing to the database.
 *
 * For every collection it reports:
 *   - Duplicate IDs: the same `_id` used more than once within one future SQL table. Documents' own `_id`s are
 *     unique already; the `_id`s of things stored inside documents (order lines, saved addresses,
 *     sub-categories, chat messages, …) are not checked by MongoDB, and each of those lists becomes a table.
 *     Hex IDs are compared in lowercase, as SQL will store them.
 *   - IDs that don't fit CHAR(24): anything other than an ObjectId or a 24-character hex string.
 *   - For each duplicate, every other place in the database that mentions it (an ObjectId field, a link or
 *     other text, or an object key such as cartData's), so you know what to update before giving a copy a new ID.
 *
 * Usage:
 *   npm run check:ids
 *   npm run check:ids -- --only orders,users        # just these collections
 *   npm run check:ids -- --skip ratelimithits       # all but these
 *   npm run check:ids -- --json > id-report.json    # the full report as JSON
 *
 * The shopping assistant's collections (chatsessions, productembeddings) are not migrated and always skipped.
 *
 * Exit code: 0 no problems, 1 problems found, 2 the check couldn't run.
 */

import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import { IdAudit, findReferences, type Duplicate, type GroupStats } from '../utils/idAudit.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

/** Collections whose documents use text IDs by design; their SQL tables take a TEXT key, not CHAR(24). */
const TEXT_ID_COLLECTIONS: Record<string, string> = {
    joblocks: 'job name',
    ratelimithits: 'rate-limit key'
};

/** Collections that are not moving to SQL (the removed shopping assistant's data); never checked. */
const NOT_MIGRATED = new Set(['chatsessions', 'productembeddings']);

/** How many duplicates and references per duplicate the text report lists (the JSON report has them all). */
const SHOWN_DUPLICATES = 25;
const SHOWN_REFERENCES = 10;

interface Reference {
    collection: string;
    docId: string;
    at: string;
    how: 'value' | 'text' | 'key';
}

const args = process.argv.slice(2);
const listArg = (name: string): string[] | null => {
    const i = args.indexOf(name);
    if (i === -1) return null;
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${name} needs a comma-separated list of collections`);
    return value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
};

const connectionStringFor = (uri: string, dbName: string): string => {
    if (uri.includes('?')) {
        const [base, query] = uri.split('?');
        const cleanBase = base.replace(/\/+$/, '');
        return cleanBase.endsWith(`/${dbName}`) ? `${cleanBase}?${query}` : `${cleanBase}/${dbName}?${query}`;
    }
    const cleanBase = uri.replace(/\/+$/, '');
    return cleanBase.endsWith(`/${dbName}`) ? cleanBase : `${cleanBase}/${dbName}`;
};

const groupName = (g: { collection: string; path: string }): string => (g.path ? `${g.collection}.${g.path}` : g.collection);

/** Problems with a group's IDs other than duplicates; empty when it is fine. */
const formatProblems = (g: GroupStats): string[] => {
    const problems: string[] = [];
    const textByDesign = g.path === '' && g.collection in TEXT_ID_COLLECTIONS;
    if (g.formats.other > 0 && !textByDesign) {
        problems.push(`${g.formats.other} ID(s) don't fit CHAR(24), e.g. ${g.otherSamples.map((s) => JSON.stringify(s)).join(', ')}`);
    }
    if (g.missing > 0) problems.push(`${g.missing} place(s) with a null _id`);
    return problems;
};

const run = async (): Promise<number> => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    const dbName = process.env.DB_NAME || 'ecommerceDB';
    const only = listArg('--only');
    const skip = new Set(listArg('--skip') ?? []);
    const json = args.includes('--json');
    const log = json ? (..._: unknown[]) => {} : console.log;

    await mongoose.connect(connectionStringFor(uri, dbName), { serverSelectionTimeoutMS: 8000 });
    try {
        const db = mongoose.connection.db!;
        const all = (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray())
            .map((c) => c.name)
            .filter((name) => !name.startsWith('system.') && !NOT_MIGRATED.has(name))
            .sort();
        const unknown = (only ?? []).filter((name) => !all.includes(name));
        if (unknown.length > 0) throw new Error(`No such collection(s) in ${dbName}: ${unknown.join(', ')}`);
        const collections = all.filter((name) => (only ? only.includes(name) : true) && !skip.has(name));

        log(`Checking IDs in ${dbName} (read-only): ${collections.length} collection(s)\n`);

        // Pass 1: every ID, group by group
        const audit = new IdAudit();
        const documents: Record<string, number> = {};
        for (const name of collections) {
            let count = 0;
            for await (const doc of db.collection(name).find({}, { batchSize: 500 })) {
                audit.addDocument(name, doc as Record<string, unknown>);
                count += 1;
            }
            documents[name] = count;
            log(`  ${name}: ${count} document(s)`);
        }

        const groups = audit.getGroups();
        const duplicates = audit.getDuplicates();

        // Pass 2: where else each duplicated ID is mentioned, across every collection (not only the checked ones)
        const references = new Map<string, Reference[]>();
        const wanted = new Set(duplicates.filter((d) => !d.id.includes(':')).map((d) => d.id));
        if (wanted.size > 0) {
            for (const name of all) {
                for await (const doc of db.collection(name).find({}, { batchSize: 500 })) {
                    const docId = String((doc as { _id?: unknown })._id);
                    findReferences(doc as Record<string, unknown>, wanted, (at, id, how) => {
                        const list = references.get(id) ?? [];
                        list.push({ collection: name, docId, at, how });
                        references.set(id, list);
                    });
                }
            }
        }

        const problemGroups = groups
            .map((g) => ({ group: g, problems: formatProblems(g) }))
            .filter((p) => p.problems.length > 0);
        const ok = duplicates.length === 0 && problemGroups.length === 0;

        if (json) {
            const report = {
                database: dbName,
                checkedAt: new Date().toISOString(),
                ok,
                documents,
                groups: groups.map((g) => ({ table: groupName(g), ...g, problems: formatProblems(g) })),
                duplicates: duplicates.map((d) => ({ table: groupName(d), ...d, references: references.get(d.id) ?? [] }))
            };
            console.log(JSON.stringify(report, null, 2));
            return ok ? 0 : 1;
        }

        printGroups(groups);
        printDuplicates(duplicates, references);
        if (problemGroups.length > 0) {
            console.log('\nIDs that need attention:');
            for (const { group, problems } of problemGroups) {
                for (const problem of problems) console.log(`  ${groupName(group)}: ${problem}`);
            }
        }
        console.log(
            ok
                ? '\n✅ No problems: every ID is unique within its future table and fits CHAR(24).'
                : `\n❌ Found ${duplicates.length} duplicated ID(s) and ${problemGroups.length} table(s) with other ID problems.`
        );
        return ok ? 0 : 1;
    } finally {
        await mongoose.disconnect();
    }
};

const printGroups = (groups: GroupStats[]): void => {
    console.log('\nIDs per future table:');
    const rows = groups.map((g) => {
        const textByDesign = g.path === '' && TEXT_ID_COLLECTIONS[g.collection];
        return {
            table: groupName(g),
            ids: String(g.ids),
            objectId: String(g.formats.objectId),
            hexText: String(g.formats.hexString),
            other: String(g.formats.other) + (textByDesign && g.formats.other > 0 ? ` (${textByDesign}: TEXT key)` : '')
        };
    });
    const header = { table: 'table', ids: 'IDs', objectId: 'ObjectId', hexText: 'hex text', other: 'other' };
    const widths = Object.fromEntries(
        (Object.keys(header) as (keyof typeof header)[]).map((k) => [k, Math.max(header[k].length, ...rows.map((r) => r[k].length))])
    ) as Record<keyof typeof header, number>;
    for (const r of [header, ...rows]) {
        console.log(
            `  ${r.table.padEnd(widths.table)}  ${r.ids.padStart(widths.ids)}  ${r.objectId.padStart(widths.objectId)}  ` +
                `${r.hexText.padStart(widths.hexText)}  ${r.other}`
        );
    }
};

const printDuplicates = (duplicates: Duplicate[], references: Map<string, Reference[]>): void => {
    if (duplicates.length === 0) {
        console.log('\nDuplicate IDs: none');
        return;
    }
    console.log(`\nDuplicate IDs: ${duplicates.length}`);
    for (const d of duplicates.slice(0, SHOWN_DUPLICATES)) {
        console.log(`\n  ${groupName(d)}  ${d.id}  used ${d.locations.length} times:`);
        for (const location of d.locations) console.log(`    - ${location}`);
        const refs = references.get(d.id) ?? [];
        if (refs.length === 0) {
            console.log('    Mentioned nowhere else: a copy can take a new ID safely.');
            continue;
        }
        console.log(`    Mentioned in ${refs.length} other place(s); update these too if you give a copy a new ID:`);
        for (const r of refs.slice(0, SHOWN_REFERENCES)) console.log(`      ${r.collection} ${r.docId} ${r.at} (${r.how})`);
        if (refs.length > SHOWN_REFERENCES) console.log(`      … and ${refs.length - SHOWN_REFERENCES} more (see --json)`);
    }
    if (duplicates.length > SHOWN_DUPLICATES) {
        console.log(`\n  … and ${duplicates.length - SHOWN_DUPLICATES} more duplicated ID(s) (see --json)`);
    }
};

run()
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
        console.error('💥 The ID check failed:', err instanceof Error ? err.message : err);
        process.exit(2);
    });
