import { and, eq, gte, inArray, lte, or, sql, type SQL } from 'drizzle-orm';
import type { MySqlColumn } from 'drizzle-orm/mysql-core';
import { products } from '../db/schema/products.js';
import { sqlOrderBy, type KeysetSort } from './keysetPaging.js';

/**
 * Query parameters of GET /product/list, turned into SQL conditions on `products` and an ORDER BY.
 *
 *   category=A,B            category names (single or comma-separated)
 *   subCategory=A,B         sub-category names; usually sent together with `category`
 *   minPrice / maxPrice     price range (invalid values are ignored)
 *   bestseller, minRating, minDiscount   see offerFilters
 *   minStock / maxStock     total stock range, whole numbers ≥ 0 (the admin's in/low/out-of-stock views)
 *   sort=<key>              one of PRODUCT_SORTS (default newest)
 *
 * Invalid or out-of-range values are ignored, so a bad link shows more products rather than an error.
 * Each function returns a list of conditions to AND together (empty = no filter).
 */
export function productListFilter(q: Record<string, unknown>): SQL[] {
    const conditions: SQL[] = [];

    // Names match exactly (case and accents count), as they did in MongoDB; the plain IN lets the index serve it
    const categories = toList(q.category);
    if (categories.length > 0) conditions.push(exactIn(products.category, categories));
    const subCategories = toList(q.subCategory);
    if (subCategories.length > 0) conditions.push(exactIn(products.subCategory, subCategories));

    conditions.push(...range(products.price, toBoundedNumber(q.minPrice, 0, Number.MAX_SAFE_INTEGER), toBoundedNumber(q.maxPrice, 0, Number.MAX_SAFE_INTEGER)));
    conditions.push(...offerFilters(q), ...stockFilter(q));
    return conditions;
}

/**
 * The storefront's "Show only", rating and discount filters for GET /product/list.
 *
 *   bestseller=true|false   the admin's bestseller flag
 *   minRating=1..5          average rating at least this (products without reviews have 0, so they drop out)
 *   minDiscount=1..100      discount of at least this many percent: the product-wide `discount`, or an active
 *                           variant's `discountPercent` (derived from its MRP; products.max_active_variant_discount
 *                           holds the highest one)
 *
 * Invalid or out-of-range values are ignored, like the other list filters.
 */
export function offerFilters(q: Record<string, unknown>): SQL[] {
    const conditions: SQL[] = [];

    if (q.bestseller === 'true' || q.bestseller === 'false') {
        conditions.push(eq(products.bestseller, q.bestseller === 'true'));
    }

    const minRating = toBoundedNumber(q.minRating, 1, 5);
    if (minRating !== undefined) conditions.push(gte(products.ratingAverage, minRating));

    const minDiscount = toBoundedNumber(q.minDiscount, 1, 100);
    if (minDiscount !== undefined) {
        conditions.push(or(gte(products.discount, minDiscount), gte(products.maxActiveVariantDiscount, minDiscount)) as SQL);
    }

    return conditions;
}

/** minStock / maxStock: whole numbers, 0 to 10 million. maxStock=0 is "out of stock". */
export function stockFilter(q: Record<string, unknown>): SQL[] {
    const min = toBoundedNumber(q.minStock, 0, 10_000_000, true);
    const max = toBoundedNumber(q.maxStock, 0, 10_000_000, true);
    return range(products.stock, min, max);
}

/** The conditions ANDed together (undefined = every product). */
export const whereAll = (conditions: readonly (SQL | undefined)[]): SQL | undefined => {
    const list = conditions.filter((c): c is SQL => c !== undefined);
    return list.length === 0 ? undefined : list.length === 1 ? list[0] : and(...list);
};

/**
 * Sort keys. Each ends with `_id` in the same direction, so products that share a value (many share a price)
 * keep one fixed order and don't repeat or vanish between pages.
 *
 * `field` is the one sort field; `keyset` marks the sorts cursor paging supports: name, price and date (the
 * sorts the storefront pages through). Stock and discount (admin sorts) page by number only, as they always did.
 */
export interface ProductSort extends KeysetSort {
    keyset: boolean;
}

const sortOn = (field: string, direction: 1 | -1, keyset = true): ProductSort => ({ field, direction, keyset });

export const PRODUCT_SORTS: Readonly<Record<string, ProductSort>> = Object.freeze({
    newest: sortOn('date', -1),
    oldest: sortOn('date', 1),
    'low-high': sortOn('price', 1),
    price_asc: sortOn('price', 1),
    'high-low': sortOn('price', -1),
    price_desc: sortOn('price', -1),
    'name-asc': sortOn('name', 1),
    'name-desc': sortOn('name', -1),
    'stock-asc': sortOn('stock', 1, false),
    'stock-desc': sortOn('stock', -1, false),
    'discount-desc': sortOn('discount', -1, false)
});

export const DEFAULT_PRODUCT_SORT = 'newest';

/** The sort key from the query, or null when none (or an unknown one) was given. */
export function productSortKey(value: unknown): string | null {
    return typeof value === 'string' && Object.hasOwn(PRODUCT_SORTS, value) ? value : null;
}

const SORT_COLUMNS: Readonly<Record<string, MySqlColumn>> = Object.freeze({
    date: products.date,
    price: products.price,
    name: products.name,
    stock: products.stock,
    discount: products.discount
});

/** The column a ProductSort orders by. */
export function sortColumn(sort: KeysetSort): MySqlColumn {
    const column = SORT_COLUMNS[sort.field];
    if (!column) throw new Error(`No column for sort field "${sort.field}"`);
    return column;
}

/** ORDER BY for a ProductSort: its column, then the id the same way. */
export function productOrderBy(sort: KeysetSort): SQL[] {
    return sqlOrderBy(sortColumn(sort), products._id, sort.direction);
}

/** Full-text relevance (`relevance`: the MATCH expression), newest first among equals. */
export function relevanceOrderBy(relevance: SQL): SQL[] {
    return [sql`${relevance} DESC`, ...sqlOrderBy(products.date, products._id, -1)];
}

// ---- helpers ----

/** `column` is one of `values`, compared byte for byte (the column's own collation ignores case and accents). */
function exactIn(column: MySqlColumn, values: string[]): SQL {
    return and(inArray(column, values), inArray(sql`${column} COLLATE utf8mb4_bin`, values)) as SQL;
}

export function toList(value: unknown, max = 20): string[] {
    const raw: unknown[] = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
    return raw.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean).slice(0, max);
}

function range(column: MySqlColumn, min: number | undefined, max: number | undefined): SQL[] {
    const out: SQL[] = [];
    if (min !== undefined) out.push(gte(column, min));
    if (max !== undefined) out.push(lte(column, max));
    return out;
}

function toBoundedNumber(value: unknown, min: number, max: number, integer = false): number | undefined {
    if (typeof value !== 'string' || value.trim() === '') return undefined;
    const num = Number(value);
    if (!Number.isFinite(num) || num < min || num > max) return undefined;
    return integer && !Number.isInteger(num) ? undefined : num;
}
