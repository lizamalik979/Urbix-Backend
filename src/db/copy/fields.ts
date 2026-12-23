/**
 * Field helpers shared by the copy areas, so every area treats IDs, text lengths, dates and blanks the same way.
 * Each takes the IssueLog and the place (`table`, `at`) so problems are reported where they occur.
 */
import { idString, idTimestamp, isValidId } from '../ids.js';
import type { IssueLog } from './framework.js';

/** Where a value sits, for issue messages: the MySQL table and `<doc _id>[ path]`. */
export interface Place {
    issues: IssueLog;
    table: string;
    at: string;
}

/** `<doc _id>` or `<doc _id> <path>`. */
export const placeOf = (issues: IssueLog, table: string, doc: { _id?: unknown }, path = ''): Place => ({
    issues,
    table,
    at: `${idString(doc._id) ?? '(no _id)'}${path ? ` ${path}` : ''}`,
});

/** A 24-hex ID (lowercased) from an ObjectId or hex string; null when absent. Reports anything else as an error. */
export const idOf = (place: Place, field: string, value: unknown): string | null => {
    if (value === undefined || value === null || value === '') return null;
    const id = idString(value);
    if (id && isValidId(id)) return id.toLowerCase();
    place.issues.add('error', place.table, place.at, `${field}: ${JSON.stringify(String(value))} is not a 24-hex ID`);
    return null;
};

/** Like idOf, but the field is required: reports an error when it is missing. Returns '' then (never written). */
export const requiredIdOf = (place: Place, field: string, value: unknown): string => {
    const id = idOf(place, field, value);
    if (id === null && (value === undefined || value === null || value === '')) {
        place.issues.add('error', place.table, place.at, `${field} is missing`);
    }
    return id ?? '';
};

/** The value as text: strings as they are, numbers and booleans converted, anything else (or nothing) ''. */
export const textOf = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return '';
};

/** Text that must fit `max` characters (a VARCHAR(max) column). Longer text is reported, never cut. */
export const fits = (place: Place, field: string, value: string, max: number): string => {
    // MySQL counts characters (code points), not UTF-16 units
    const length = [...value].length;
    if (length > max) place.issues.add('error', place.table, place.at, `${field} is ${length} characters, the column holds ${max}`);
    return value;
};

/** textOf + fits. */
export const textFits = (place: Place, field: string, value: unknown, max: number): string => fits(place, field, textOf(value), max);

/** Text for a nullable column: '' (and absent) become NULL. */
export const nullableText = (place: Place, field: string, value: unknown, max?: number): string | null => {
    const text = textOf(value);
    if (text === '') return null;
    return max === undefined ? text : fits(place, field, text, max);
};

/** A Date from a Date, an ISO string or epoch milliseconds; null when absent or unreadable (unreadable is reported). */
export const dateOf = (place: Place, field: string, value: unknown): Date | null => {
    if (value === undefined || value === null || value === '') return null;
    const date = value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
    if (date && !Number.isNaN(date.getTime())) return date;
    place.issues.add('error', place.table, place.at, `${field}: ${JSON.stringify(String(value))} is not a date`);
    return null;
};

/**
 * createdAt / updatedAt for a NOT NULL column. Documents from before `timestamps: true` lack them: createdAt is
 * then taken from the `_id`'s creation time and updatedAt from createdAt (reported as 'fixed').
 */
export const timestampsOf = (place: Place, doc: SourceLike): { createdAt: Date; updatedAt: Date } => {
    let createdAt = dateOf(place, 'createdAt', doc.createdAt);
    if (!createdAt) {
        const id = idString(doc._id);
        createdAt = id && isValidId(id) ? idTimestamp(id) : new Date(0);
        place.issues.add('fixed', place.table, place.at, 'createdAt missing: taken from the ID');
    }
    let updatedAt = dateOf(place, 'updatedAt', doc.updatedAt);
    if (!updatedAt) {
        updatedAt = createdAt;
        place.issues.add('fixed', place.table, place.at, 'updatedAt missing: set to createdAt');
    }
    return { createdAt, updatedAt };
};

type SourceLike = { _id?: unknown; createdAt?: unknown; updatedAt?: unknown };

/** A finite number, or `fallback` when absent. Non-numeric values are reported. */
export const numberOf = (place: Place, field: string, value: unknown, fallback: number): number => {
    if (value === undefined || value === null || value === '') return fallback;
    const n = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(n)) return n;
    place.issues.add('error', place.table, place.at, `${field}: ${JSON.stringify(String(value))} is not a number`);
    return fallback;
};

/** A nullable number: absent stays null. */
export const nullableNumberOf = (place: Place, field: string, value: unknown): number | null => {
    if (value === undefined || value === null || value === '') return null;
    const n = numberOf(place, field, value, Number.NaN);
    return Number.isNaN(n) ? null : n;
};

/** A whole number (INT / BIGINT column); fractions are reported. */
export const intOf = (place: Place, field: string, value: unknown, fallback: number): number => {
    const n = numberOf(place, field, value, fallback);
    if (!Number.isInteger(n)) {
        place.issues.add('error', place.table, place.at, `${field}: ${n} is not a whole number`);
        return fallback;
    }
    return n;
};

export const nullableIntOf = (place: Place, field: string, value: unknown): number | null => {
    if (value === undefined || value === null || value === '') return null;
    const n = intOf(place, field, value, Number.NaN);
    return Number.isNaN(n) ? null : n;
};

export const boolOf = (value: unknown, fallback = false): boolean => (typeof value === 'boolean' ? value : fallback);

/**
 * A JSON-safe copy of a nested value for a JSON column: ObjectIds become hex strings, Dates ISO strings,
 * Maps plain objects; Mongoose-only keys (`__v`) are left out. `_id`s of nested objects are kept as hex text.
 */
export const plainJson = (value: unknown): unknown => {
    if (value === null || value === undefined) return value ?? null;
    if (value instanceof Date) return value.toISOString();
    if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, plainJson(v)]));
    if (Array.isArray(value)) return value.map(plainJson);
    if (typeof value === 'object') {
        const v = value as { _bsontype?: string; toHexString?: () => string; toString(): string };
        if (v._bsontype === 'ObjectId' && typeof v.toHexString === 'function') return v.toHexString();
        if (v._bsontype === 'Decimal128' || v._bsontype === 'Long' || v._bsontype === 'Double' || v._bsontype === 'Int32') return Number(v.toString());
        const out: Record<string, unknown> = {};
        for (const [k, child] of Object.entries(value)) if (k !== '__v') out[k] = plainJson(child);
        return out;
    }
    return value;
};
