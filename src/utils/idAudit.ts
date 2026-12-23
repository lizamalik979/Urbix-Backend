/**
 * ID checks for the move to SQL, where every table keeps MongoDB-style IDs as a CHAR(24) primary key
 * (see src/scripts/checkDuplicateIds.ts, which runs them over the database).
 *
 * MongoDB keeps a document's own `_id` unique within its collection, but not the `_id`s of things stored
 * inside documents (order lines, saved addresses, sub-categories, chat messages). Each of those lists
 * becomes its own SQL table, so their IDs must be unique across every document of the collection.
 *
 * An ID "group" is one future SQL table: a collection's documents (path '') or one list inside them,
 * written with its array indexes removed, e.g. `items[]` or `messages[].products[]`.
 */

/** How an ID is stored. Only `objectId` and `hexString` fit a CHAR(24) column as they are. */
export type IdFormat = 'objectId' | 'hexString' | 'other';

const HEX24 = /^[0-9a-f]{24}$/i;
const HEX24_ANYWHERE = /[0-9a-f]{24}/gi;

interface ObjectIdLike {
    _bsontype: 'ObjectId';
    toHexString(): string;
}

export const isObjectId = (value: unknown): value is ObjectIdLike =>
    typeof value === 'object' &&
    value !== null &&
    (value as { _bsontype?: unknown })._bsontype === 'ObjectId' &&
    typeof (value as { toHexString?: unknown }).toHexString === 'function';

/** Plain documents and sub-documents only: not ObjectIds, Dates, Binary, Decimal128 and the like. */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
};

/**
 * The value an ID is compared by, and its format. Hex strings are lowercased, because the SQL column stores
 * lowercase: `ABC…` and `abc…` would be the same key there. Returns null when there is no ID.
 */
export const idKey = (value: unknown): { key: string; format: IdFormat } | null => {
    if (value === undefined || value === null) return null;
    if (isObjectId(value)) return { key: value.toHexString(), format: 'objectId' };
    if (typeof value === 'string' && HEX24.test(value)) return { key: value.toLowerCase(), format: 'hexString' };
    return { key: `${typeof value}:${String(value)}`, format: 'other' };
};

const join = (base: string, key: string): string => (base ? `${base}.${key}` : key);

/**
 * Calls `visit` for every `_id` stored inside `doc` (not the document's own `_id`): elements of lists and
 * nested objects that carry one, at any depth.
 *   path: the group, e.g. `items[]`;  at: the exact place in this document, e.g. `items[2]`.
 */
export const walkEmbeddedIds = (
    doc: Record<string, unknown>,
    visit: (path: string, at: string, id: unknown) => void
): void => {
    const walk = (value: unknown, path: string, at: string, isRoot: boolean): void => {
        if (Array.isArray(value)) {
            value.forEach((element, i) => walk(element, `${path}[]`, `${at}[${i}]`, false));
            return;
        }
        if (!isPlainObject(value)) return;
        if (!isRoot && '_id' in value) visit(path, at, value._id);
        for (const [key, child] of Object.entries(value)) {
            if (key === '_id') continue;
            walk(child, join(path, key), join(at, key), false);
        }
    };
    walk(doc, '', '', true);
};

/**
 * Calls `onRef` wherever `doc` mentions one of `wanted` (lowercase hex IDs): as an ObjectId value, inside a
 * text value (an exact ID, or one in a link such as `/products/<id>`), or as an object key (cartData is keyed
 * by product ID). `_id` fields are skipped: they are the IDs themselves, not references to them.
 */
export const findReferences = (
    doc: Record<string, unknown>,
    wanted: ReadonlySet<string>,
    onRef: (at: string, id: string, how: 'value' | 'text' | 'key') => void
): void => {
    const walk = (value: unknown, at: string): void => {
        if (isObjectId(value)) {
            const hex = value.toHexString();
            if (wanted.has(hex)) onRef(at, hex, 'value');
            return;
        }
        if (typeof value === 'string') {
            for (const match of value.matchAll(HEX24_ANYWHERE)) {
                const hex = match[0].toLowerCase();
                if (wanted.has(hex)) onRef(at, hex, 'text');
            }
            return;
        }
        if (Array.isArray(value)) {
            value.forEach((element, i) => walk(element, `${at}[${i}]`));
            return;
        }
        if (!isPlainObject(value)) return;
        for (const [key, child] of Object.entries(value)) {
            if (key === '_id') continue;
            const lower = key.toLowerCase();
            if (HEX24.test(key) && wanted.has(lower)) onRef(join(at, key), lower, 'key');
            walk(child, join(at, key));
        }
    };
    walk(doc, '');
};

export interface GroupStats {
    collection: string;
    /** '' for the collection's documents, else the list inside them, e.g. `items[]`. */
    path: string;
    ids: number;
    /** Places whose `_id` field is there but null (each would need an ID in SQL). */
    missing: number;
    formats: Record<IdFormat, number>;
    /** Up to 5 IDs in the `other` format, as stored. */
    otherSamples: string[];
}

export interface Duplicate {
    collection: string;
    path: string;
    /** The ID as it would be stored in SQL (lowercase hex), or `type:value` for other formats. */
    id: string;
    /** Every place it occurs: `<document _id>` plus the place inside it, e.g. `65a1… items[2]`. */
    locations: string[];
}

/** Collects IDs group by group and finds the ones used more than once. */
export class IdAudit {
    private readonly groups = new Map<string, GroupStats>();
    /** `group\0key` → where the ID was first seen. */
    private readonly firstSeen = new Map<string, string>();
    private readonly duplicates = new Map<string, Duplicate>();

    private group(collection: string, path: string): GroupStats {
        const name = `${collection}\0${path}`;
        let stats = this.groups.get(name);
        if (!stats) {
            stats = { collection, path, ids: 0, missing: 0, formats: { objectId: 0, hexString: 0, other: 0 }, otherSamples: [] };
            this.groups.set(name, stats);
        }
        return stats;
    }

    /** One document: its own `_id` and every `_id` inside it. */
    addDocument(collection: string, doc: Record<string, unknown>): void {
        const docId = idKey(doc._id)?.key ?? '(no _id)';
        this.add(collection, '', docId, '', doc._id);
        walkEmbeddedIds(doc, (path, at, id) => this.add(collection, path, docId, at, id));
    }

    private add(collection: string, path: string, docId: string, at: string, raw: unknown): void {
        const stats = this.group(collection, path);
        const id = idKey(raw);
        if (!id) {
            stats.missing += 1;
            return;
        }
        stats.ids += 1;
        stats.formats[id.format] += 1;
        if (id.format === 'other' && stats.otherSamples.length < 5) stats.otherSamples.push(String(raw));

        const location = at ? `${docId} ${at}` : docId;
        const name = `${collection}\0${path}\0${id.key}`;
        const first = this.firstSeen.get(name);
        if (first === undefined) {
            this.firstSeen.set(name, location);
            return;
        }
        const duplicate = this.duplicates.get(name);
        if (duplicate) duplicate.locations.push(location);
        else this.duplicates.set(name, { collection, path, id: id.key, locations: [first, location] });
    }

    getGroups(): GroupStats[] {
        return [...this.groups.values()].sort(
            (a, b) => a.collection.localeCompare(b.collection) || a.path.localeCompare(b.path)
        );
    }

    getDuplicates(): Duplicate[] {
        return [...this.duplicates.values()].sort(
            (a, b) => a.collection.localeCompare(b.collection) || a.path.localeCompare(b.path) || a.id.localeCompare(b.id)
        );
    }
}
