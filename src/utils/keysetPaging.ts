import mongoose from 'mongoose';
import { ApiError } from './ApiError.js';

/**
 * Keyset ("cursor") paging over a sort of one field plus `_id` as the tiebreaker, e.g. { date: -1, _id: -1 }.
 *
 * The next page is "everything after the last row of this one" in sort order, so it costs the same however far
 * the client has scrolled, and rows don't repeat or go missing when others are added in between (as they can with
 * skip/limit). The field must be present on every document: a missing value sorts as null, which $gt/$lt can't
 * step past.
 *
 * The cursor is opaque to clients: base64url JSON of { s: sort key, v: last value, id: last _id }.
 */

export type SortDirection = 1 | -1;

export interface KeysetSort {
    field: string;
    direction: SortDirection;
}

export interface Cursor {
    sortKey: string;
    value: string | number;
    id: string;
}

export function encodeCursor(cursor: Cursor): string {
    return Buffer.from(JSON.stringify({ s: cursor.sortKey, v: cursor.value, id: cursor.id })).toString('base64url');
}

/**
 * The cursor a client sent back. Empty means the first page (null). A cursor that doesn't parse, or that was
 * made for a different sort, is a 400: following it would skip or repeat rows.
 */
export function decodeCursor(raw: unknown, sortKey: string): Cursor | null {
    if (raw === undefined || raw === '') return null;
    if (typeof raw !== 'string' || raw.length > 500) throw new ApiError(400, 'Invalid cursor');

    let parsed: unknown;
    try {
        parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    } catch {
        throw new ApiError(400, 'Invalid cursor');
    }
    const { s, v, id } = (parsed ?? {}) as Record<string, unknown>;
    const valueOk = typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
    if (typeof s !== 'string' || !valueOk || typeof id !== 'string' || !mongoose.isValidObjectId(id)) {
        throw new ApiError(400, 'Invalid cursor');
    }
    if (s !== sortKey) {
        throw new ApiError(400, 'This cursor was made for a different sort. Start again from the first page.');
    }
    return { sortKey: s, value: v as string | number, id };
}

/** The filter for "after this row" in the given sort order. */
export function afterCondition(sort: KeysetSort, cursor: Cursor): Record<string, unknown> {
    const op = sort.direction === 1 ? '$gt' : '$lt';
    const id = new mongoose.Types.ObjectId(cursor.id);
    return {
        $or: [
            { [sort.field]: { [op]: cursor.value } },
            { [sort.field]: cursor.value, _id: { [op]: id } }
        ]
    };
}

/** `filter` AND `condition`, keeping any $or / $and the filter already has. */
export function andFilter(filter: Record<string, unknown>, condition: Record<string, unknown>): Record<string, unknown> {
    const existing = Array.isArray(filter.$and) ? filter.$and : [];
    return { ...filter, $and: [...existing, condition] };
}

/** The cursor that continues after `last`, or null when there is no row to continue from. */
export function cursorAfter(
    last: Record<string, unknown> | undefined,
    sort: KeysetSort,
    sortKey: string
): string | null {
    if (!last) return null;
    const value = last[sort.field];
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    return encodeCursor({ sortKey, value, id: String(last._id) });
}
