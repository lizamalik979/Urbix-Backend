import type { PipelineStage } from 'mongoose';
import { escapeRegex } from './validate.js';

/**
 * Catalogue search by product name or variant SKU (GET /product/list?search=…&searchMode=catalog).
 *
 * Each product stores derived search fields (`search`, kept up to date by a pre-validate hook in
 * product.model.ts and backfilled by services/backfills.ts):
 *
 *   search.name     the name, normalised: "Nanima's Harvest Orange" → "nanimas harvest orange"
 *   search.tokens   its distinct words: ["nanimas", "harvest", "orange"] (indexed: prefix lookups)
 *   search.skus     every variant SKU, upper-cased: ["DMY-SWT-01196-200G"] (indexed: exact SKU lookups, ranking)
 *   search.skuText  the same SKUs joined by spaces (indexed: "part of a SKU" lookups). A regex that isn't anchored
 *                   can be checked against the keys of a plain index, but not of an array (multikey) index, where
 *                   MongoDB would fetch every product to test it.
 *   search.v        SEARCH_VERSION, so the backfill can redo products when the rules change
 *
 * Matching: the query is split on spaces and EVERY word must match, either as the start of a word in the name
 * or as part of a SKU. "village harv" finds names with a word starting "village" and one starting "harv";
 * "01199" and "dmy-swt-01199" find that SKU. A query that is exactly one SKU returns only that product.
 *
 * Conditions use `$regex` strings, never RegExp objects: the list's count cache keys on JSON.stringify(filter),
 * which would turn every RegExp into `{}` and give different searches the same cached count.
 */

/** Bump when normaliseText or the stored fields change; the backfill then recomputes every product. */
export const SEARCH_VERSION = 2;

/** Longest query that is searched; the rest is ignored. */
export const MAX_SEARCH_LENGTH = 100;

/** Most words of a query that are matched (each adds a condition). */
const MAX_SEARCH_WORDS = 8;

export interface ProductSearchFields {
    v: number;
    name: string;
    tokens: string[];
    skus: string[];
    skuText: string;
}

/**
 * Lower-case, Latin accents removed, apostrophes dropped ("Nanima's" → "nanimas"), every other character that
 * isn't a letter or digit turned into a space, spaces collapsed. Letters of other scripts (Devanagari etc.) and
 * their vowel signs are kept.
 */
export function normaliseText(text: unknown): string {
    if (typeof text !== 'string') return '';
    return text
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/['’`]/g, '')
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
        .trim();
}

/** A SKU as stored for search: trimmed and upper-cased ('' when missing). */
export function normaliseSku(sku: unknown): string {
    return typeof sku === 'string' ? sku.trim().toUpperCase() : '';
}

/** The derived search fields for a product's name and variants. */
export function productSearchFields(name: unknown, variants: unknown): ProductSearchFields {
    const normalised = normaliseText(name);
    const tokens = normalised ? [...new Set(normalised.split(' '))] : [];
    const list = Array.isArray(variants) ? variants : [];
    const skus = [...new Set(list.map((v) => normaliseSku((v as { sku?: unknown } | null)?.sku)).filter(Boolean))];
    return { v: SEARCH_VERSION, name: normalised, tokens, skus, skuText: skus.join(' ') };
}

/** The query as searched: trimmed, inner spaces collapsed, at most MAX_SEARCH_LENGTH characters. */
export function cleanSearchQuery(value: unknown): string {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_LENGTH).trim();
}

/** One word, no spaces, with a digit: worth an exact SKU lookup first. */
export function looksLikeSku(query: string): boolean {
    return /^[\p{L}\p{N}][\p{L}\p{N}\-_./]*$/u.test(query) && /\d/.test(query);
}

/**
 * The Mongo filter for a (cleaned) query: every word must match a name word's start or part of a SKU.
 * Null when nothing searchable is left (e.g. only punctuation).
 */
export function catalogSearchFilter(query: string): Record<string, unknown> | null {
    const words = [...new Set(query.split(' ').filter(Boolean))].slice(0, MAX_SEARCH_WORDS);
    const conditions: Record<string, unknown>[] = [];

    for (const word of words) {
        const either: Record<string, unknown>[] = [];

        // "dmy-swt" in a name is two words: both must start a word of the name
        const parts = normaliseText(word).split(' ').filter(Boolean);
        if (parts.length === 1) {
            either.push({ 'search.tokens': { $regex: `^${escapeRegex(parts[0])}` } });
        } else if (parts.length > 1) {
            either.push({ $and: parts.map((p) => ({ 'search.tokens': { $regex: `^${escapeRegex(p)}` } })) });
        }

        const sku = normaliseSku(word);
        // Words never contain spaces, so a match can't run across two SKUs of skuText
        if (/[\p{L}\p{N}]/u.test(sku)) either.push({ 'search.skuText': { $regex: escapeRegex(sku) } });

        if (either.length === 1) conditions.push(either[0]);
        else if (either.length > 1) conditions.push({ $or: either });
    }

    return conditions.length > 0 ? { $and: conditions } : null;
}

/**
 * Aggregation stages that rank matches, best first:
 *   0 exact SKU · 1 SKU starts with the query · 2 exact name · 3 name starts with the query ·
 *   4 the query's words appear in order (from the start of a word) · 5 every other match
 * then newest, then _id, so the order is fixed between pages. The rank is left in `_searchRank`.
 */
export function searchRankStages(query: string): PipelineStage[] {
    const sku = normaliseSku(query);
    const name = normaliseText(query);
    const skus = { $ifNull: ['$search.skus', []] };
    const storedName = { $ifNull: ['$search.name', ''] };
    const skuStartsWith = {
        $anyElementTrue: [{ $map: { input: skus, as: 's', in: { $eq: [{ $indexOfCP: ['$$s', sku] }, 0] } } }]
    };

    const branches: { case: unknown; then: number }[] = [
        { case: { $in: [sku, skus] }, then: 0 },
        { case: skuStartsWith, then: 1 }
    ];
    if (name) {
        branches.push(
            { case: { $eq: [storedName, name] }, then: 2 },
            { case: { $eq: [{ $indexOfCP: [storedName, name] }, 0] }, then: 3 },
            { case: { $gte: [{ $indexOfCP: [{ $concat: [' ', storedName] }, ` ${name}`] }, 0] }, then: 4 }
        );
    }

    return [
        { $addFields: { _searchRank: { $switch: { branches, default: 5 } } } } as PipelineStage.AddFields,
        { $sort: { _searchRank: 1, date: -1, _id: -1 } }
    ];
}
