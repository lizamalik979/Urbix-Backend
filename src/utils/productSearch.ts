import { and, eq, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { products, productSearchTerms } from '../db/schema/products.js';

/**
 * Product search for GET /product/list.
 *
 * Catalogue search (search=…&searchMode=catalog, admins): by product name or variant SKU. Each product row
 * stores derived search data, written with the product by src/db/productDerived.ts (from productSearchFields
 * below) and backfilled by services/backfills.ts:
 *
 *   products.search_name      the name, normalised: "Nanima's Harvest Orange" → "nanimas harvest orange" (ranking)
 *   product_search_terms      kind 'token': its distinct words ["nanimas", "harvest", "orange"] (prefix lookups);
 *                             kind 'sku': every variant SKU, upper-cased ["DMY-SWT-01196-200G"] (exact lookups,
 *                             ranking). Both compare byte for byte, so queries are normalised the same way.
 *   products.search_sku_text  the same SKUs joined by spaces ("part of a SKU" lookups)
 *   products.search_version   SEARCH_VERSION, so the backfill can redo products when the rules change
 *
 * Matching: the query is split on spaces and EVERY word must match, either as the start of a word in the name
 * or as part of a SKU. "village harv" finds names with a word starting "village" and one starting "harv";
 * "01199" and "dmy-swt-01199" find that SKU. A query that is exactly one SKU returns only that product.
 *
 * Shopper search (search=… otherwise): the FULLTEXT index ft_products_text over name, description and category
 * (fullTextQuery / fullTextMatch below), replacing MongoDB's $text.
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

// ---- Catalogue search (SQL) ----

/** `text` with LIKE's wildcards (%, _) and its escape character (\) escaped. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, '\\$&');

/** Some search term of `kind` of the product being filtered matches `condition`. */
const termExists = (kind: 'token' | 'sku', condition: SQL): SQL =>
    sql`EXISTS (SELECT 1 FROM ${productSearchTerms} WHERE ${productSearchTerms.productId} = ${products._id} AND ${productSearchTerms.kind} = ${kind} AND ${condition})`;

/** A name word of the product starts with `prefix` (already normalised). */
const tokenStartsWith = (prefix: string): SQL => termExists('token', sql`${productSearchTerms.value} LIKE ${`${escapeLike(prefix)}%`}`);

/** The product has this SKU (normaliseSku'd), exactly. */
export const hasSku = (sku: string): SQL => termExists('sku', eq(productSearchTerms.value, sku));

/** Byte-for-byte, as MongoDB compared the stored search fields (the columns themselves compare case-insensitively). */
const bin = (column: SQLWrapper): SQL => sql`${column} COLLATE utf8mb4_bin`;

/**
 * The condition for a (cleaned) query: every word must match a name word's start or part of a SKU.
 * Null when nothing searchable is left (e.g. only punctuation).
 */
export function catalogSearchFilter(query: string): SQL | null {
    const words = [...new Set(query.split(' ').filter(Boolean))].slice(0, MAX_SEARCH_WORDS);
    const conditions: SQL[] = [];

    for (const word of words) {
        const either: SQL[] = [];

        // "dmy-swt" in a name is two words: both must start a word of the name
        const parts = normaliseText(word).split(' ').filter(Boolean);
        if (parts.length === 1) {
            either.push(tokenStartsWith(parts[0]));
        } else if (parts.length > 1) {
            either.push(and(...parts.map(tokenStartsWith)) as SQL);
        }

        const sku = normaliseSku(word);
        // Words never contain spaces, so a match can't run across two SKUs of search_sku_text
        if (/[\p{L}\p{N}]/u.test(sku)) either.push(sql`${bin(products.searchSkuText)} LIKE ${`%${escapeLike(sku)}%`}`);

        if (either.length === 1) conditions.push(either[0]);
        else if (either.length > 1) conditions.push(or(...either) as SQL);
    }

    return conditions.length > 0 ? (and(...conditions) as SQL) : null;
}

/**
 * The rank of a match, best first (ORDER BY it, then newest, then id, so the order is fixed between pages):
 *   0 exact SKU · 1 SKU starts with the query · 2 exact name · 3 name starts with the query ·
 *   4 the query's words appear in order (from the start of a word) · 5 every other match
 */
export function searchRankSql(query: string): SQL {
    const sku = normaliseSku(query);
    const name = normaliseText(query);
    const branches: SQL[] = [
        sql`WHEN ${hasSku(sku)} THEN 0`,
        sql`WHEN ${termExists('sku', sql`${productSearchTerms.value} LIKE ${`${escapeLike(sku)}%`}`)} THEN 1`,
    ];
    if (name) {
        const storedName = bin(products.searchName);
        branches.push(
            sql`WHEN ${storedName} = ${name} THEN 2`,
            sql`WHEN ${storedName} LIKE ${`${escapeLike(name)}%`} THEN 3`,
            sql`WHEN CONCAT(' ', ${storedName}) LIKE ${`% ${escapeLike(name)}%`} THEN 4`,
        );
    }
    return sql`(CASE ${sql.join(branches, sql` `)} ELSE 5 END)`;
}

// ---- Shopper search: FULLTEXT ----

/** Most terms sent to the FULLTEXT search. */
const MAX_TEXT_TERMS = 16;

/**
 * Common English words that match too much to be useful. MongoDB's $text dropped stop words; the FULLTEXT index
 * does too, but not when they are searched as a prefix ("the*" would find "theme"), which is how words are sent.
 */
const STOP_WORDS = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'of', 'on', 'or', 'the',
    'this', 'to', 'with',
]);

/**
 * Splits text into words of letters, digits and marks. Apostrophes split too ("nanima's" → "nanima", "s"): the
 * index keeps "nanima's" as one word, which the prefix "nanima*" finds, while "'s" in a query would be read as
 * a separate word.
 */
const textWords = (text: string): string[] => text.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

/** The plural's singular, roughly ("candies" → "candy", "boxes" → "box", "chips" → "chip"); null when not plural. */
const singular = (word: string): string | null => {
    if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
    if (word.length > 4 && /(s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
    if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
    return null;
};

/**
 * The FULLTEXT query (BOOLEAN MODE) for a shopper's search, or null when it has no searchable word.
 *
 * Built to behave like MongoDB's $text:
 *   - words are alternatives: a product matches when it has any of them, and ranks higher with more;
 *   - each word matches as a prefix ("choco" finds "chocolate"), and a plural also as its singular ("chips"
 *     finds "chip"), in place of $text's stemming;
 *   - "a quoted phrase" must appear as written; -word excludes products with that word;
 *   - one-letter words and common stop words are ignored.
 */
export function fullTextQuery(search: string): string | null {
    const required: string[] = [];
    const excluded: string[] = [];
    const optional: string[] = [];

    // Phrases first, then the rest
    const rest = search.replace(/"([^"]*)"/g, (_m, phrase: string) => {
        const words = textWords(phrase.toLowerCase());
        if (words.length > 0) required.push(`+"${words.join(' ')}"`);
        return ' ';
    });

    for (const raw of rest.split(/\s+/)) {
        if (!raw) continue;
        const negated = raw.startsWith('-');
        const words = textWords((negated ? raw.slice(1) : raw).toLowerCase());
        for (const word of words) {
            if ([...word].length < 2 || STOP_WORDS.has(word)) continue;
            if (negated) {
                excluded.push(`-${word}`);
                continue;
            }
            optional.push(`${word}*`);
            const one = singular(word);
            if (one) optional.push(`${one}*`);
        }
    }

    const terms = [...new Set([...required, ...optional])].slice(0, MAX_TEXT_TERMS);
    if (terms.length === 0) return null;
    return [...terms, ...new Set(excluded)].join(' ');
}

/** MATCH … AGAINST for a fullTextQuery: the condition, and (in ORDER BY) the relevance. */
export const fullTextMatch = (query: string): SQL =>
    sql`MATCH (${products.name}, ${products.description}, ${products.category}) AGAINST (${query} IN BOOLEAN MODE)`;
