/**
 * The one-off MongoDB → MySQL data copy (npm run db:copy, src/scripts/copyMongoToMysql.ts).
 *
 * The store's data is split into areas (users, products, catalog, commerce), one module each in this folder.
 * An area reads its MongoDB collections through a `SourceDb`, turns every document into rows with pure
 * functions (unit-tested without a database), writes the rows through a `RowWriter`, and checks its own
 * result in `verify`. The runner wipes the target tables first (--replace), so a copy can be repeated as often
 * as needed until the cutover.
 *
 * Rules every area follows:
 *   - IDs keep their MongoDB values, lowercased (idString / asId in ../ids.ts).
 *   - Nothing is silently dropped or cut short: a value that can't be stored as it is (too long, missing a
 *     required field, an unknown shape) is reported with `ctx.issue`. 'error' issues stop a real copy before
 *     anything is written to that area; 'fixed' issues record a deliberate, lossless clean-up ('' → NULL for
 *     a unique column, a missing createdAt taken from the ID's timestamp, ...).
 *   - Only the transform reads document fields; writers get finished rows.
 */
import type { MySqlTable } from 'drizzle-orm/mysql-core';
import type { Executor } from '../tx.js';

/** A MongoDB document as the driver returns it (ObjectIds, Dates, nested objects and arrays). */
export type SourceDocument = Record<string, unknown>;

/** Read access to the MongoDB database. Tests pass arrays; the runner passes the real collections. */
export interface SourceDb {
    /** Every document of the collection, in `_id` order. A missing collection yields nothing. */
    documents(collection: string): AsyncIterable<SourceDocument>;
    /** Number of documents in the collection (0 when it doesn't exist). */
    count(collection: string): Promise<number>;
}

export type IssueLevel = 'error' | 'fixed';

export interface Issue {
    level: IssueLevel;
    /** The MySQL table the row was meant for. */
    table: string;
    /** The source document's `_id` (and the place inside it, e.g. `65a1… items[2]`). */
    at: string;
    message: string;
}

/** Collects issues; transforms report into one of these. */
export class IssueLog {
    readonly issues: Issue[] = [];

    add(level: IssueLevel, table: string, at: string, message: string): void {
        this.issues.push({ level, table, at, message });
    }

    errors(): Issue[] {
        return this.issues.filter((i) => i.level === 'error');
    }
}

/** Buffers rows per table and inserts them in batches; in a dry run it only counts them. */
export class RowWriter {
    private readonly buffers = new Map<MySqlTable, Record<string, unknown>[]>();
    private readonly written = new Map<string, number>();

    constructor(
        private readonly exec: Executor | null,
        private readonly batchSize = 500,
    ) {}

    async add<T extends MySqlTable>(table: T, row: T['$inferInsert']): Promise<void> {
        let buffer = this.buffers.get(table);
        if (!buffer) {
            buffer = [];
            this.buffers.set(table, buffer);
        }
        buffer.push(row as Record<string, unknown>);
        // Flush every table, in the order they were first used (an area adds a parent row before its
        // children), so a child batch never reaches MySQL before the parent rows its foreign keys point to.
        if (buffer.length >= this.batchSize) await this.flush();
    }

    async addAll<T extends MySqlTable>(table: T, rows: Iterable<T['$inferInsert']>): Promise<void> {
        for (const row of rows) await this.add(table, row);
    }

    private async flushTable(table: MySqlTable): Promise<void> {
        const buffer = this.buffers.get(table);
        if (!buffer || buffer.length === 0) return;
        const rows = buffer.splice(0, buffer.length);
        if (this.exec) await this.exec.insert(table).values(rows as never);
        const name = tableName(table);
        this.written.set(name, (this.written.get(name) ?? 0) + rows.length);
    }

    /** Inserts whatever is buffered, parents first. The runner calls it once more after an area's copy. */
    async flush(): Promise<void> {
        for (const table of this.buffers.keys()) await this.flushTable(table);
    }

    /** Rows written (or, in a dry run, that would be written) per table name. */
    counts(): Record<string, number> {
        return Object.fromEntries(this.written);
    }
}

/** A check an area makes after copying: MongoDB's value against MySQL's. */
export interface Check {
    name: string;
    expected: number | string;
    actual: number | string;
}

export interface CopyContext {
    source: SourceDb;
    writer: RowWriter;
    issues: IssueLog;
}

export interface VerifyContext {
    source: SourceDb;
    exec: Executor;
}

export interface CopyArea {
    name: string;
    /** The MySQL tables this area fills, parents before children (the runner wipes them in reverse). */
    tables: readonly MySqlTable[];
    /** The MongoDB collections it reads (the runner reports any store collection no area reads). */
    collections: readonly string[];
    /** Reads every document, transforms it and hands the rows to ctx.writer; reports problems to ctx.issues. */
    copy(ctx: CopyContext): Promise<void>;
    /** After a real copy: row counts and a few content totals, MongoDB against MySQL. */
    verify(ctx: VerifyContext): Promise<Check[]>;
}

/** The SQL name of a Drizzle table. */
export const tableName = (table: MySqlTable): string =>
    (table as unknown as Record<symbol, string>)[Symbol.for('drizzle:Name')];

/** A `SourceDb` over in-memory arrays, for tests. */
export const memorySource = (collections: Record<string, SourceDocument[]>): SourceDb => ({
    async *documents(collection) {
        for (const doc of collections[collection] ?? []) yield doc;
    },
    async count(collection) {
        return (collections[collection] ?? []).length;
    },
});

/** Runs an area's copy against in-memory documents, for tests: rows per table and the issues reported. */
export const copyToMemory = async (
    area: CopyArea,
    collections: Record<string, SourceDocument[]>,
): Promise<{ counts: Record<string, number>; issues: Issue[] }> => {
    const writer = new RowWriter(null);
    const issues = new IssueLog();
    await area.copy({ source: memorySource(collections), writer, issues });
    await writer.flush();
    return { counts: writer.counts(), issues: issues.issues };
};
