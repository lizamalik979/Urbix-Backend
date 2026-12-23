import type { KeysetSort } from './keysetPaging.js';

/**
 * Query parameters of GET /product/list, turned into a Mongo filter and sort.
 *
 *   category=A,B            category names (single or comma-separated)
 *   subCategory=A,B         sub-category names; usually sent together with `category`
 *   minPrice / maxPrice     price range (invalid values are ignored)
 *   bestseller, minRating, minDiscount   see offerFilters
 *   minStock / maxStock     total stock range, whole numbers ≥ 0 (the admin's in/low/out-of-stock views)
 *   sort=<key>              one of PRODUCT_SORTS (default newest)
 *
 * Invalid or out-of-range values are ignored, so a bad link shows more products rather than an error.
 */
export function productListFilter(q: Record<string, unknown>): Record<string, unknown> {
    const filter: Record<string, unknown> = {};

    const categories = toList(q.category);
    if (categories.length > 0) filter.category = { $in: categories };
    const subCategories = toList(q.subCategory);
    if (subCategories.length > 0) filter.subCategory = { $in: subCategories };

    const price = range(toBoundedNumber(q.minPrice, 0, Number.MAX_SAFE_INTEGER), toBoundedNumber(q.maxPrice, 0, Number.MAX_SAFE_INTEGER));
    if (price) filter.price = price;

    Object.assign(filter, offerFilters(q), stockFilter(q));
    return filter;
}

/**
 * The storefront's "Show only", rating and discount filters for GET /product/list, as a Mongo filter.
 *
 *   bestseller=true|false   the admin's bestseller flag
 *   minRating=1..5          average rating at least this (products without reviews have 0, so they drop out)
 *   minDiscount=1..100      discount of at least this many percent: the product-wide `discount`, or an active
 *                           variant's `discountPercent` (derived from its MRP)
 *
 * Invalid or out-of-range values are ignored, like the other list filters.
 */
export function offerFilters(q: Record<string, unknown>): Record<string, unknown> {
    const filter: Record<string, unknown> = {};

    if (q.bestseller === 'true' || q.bestseller === 'false') {
        filter.bestseller = q.bestseller === 'true';
    }

    const minRating = toBoundedNumber(q.minRating, 1, 5);
    if (minRating !== undefined) filter.ratingAverage = { $gte: minRating };

    const minDiscount = toBoundedNumber(q.minDiscount, 1, 100);
    if (minDiscount !== undefined) {
        filter.$or = [
            { discount: { $gte: minDiscount } },
            { variants: { $elemMatch: { status: 'active', discountPercent: { $gte: minDiscount } } } }
        ];
    }

    return filter;
}

/** minStock / maxStock: whole numbers, 0 to 10 million. maxStock=0 is "out of stock". */
export function stockFilter(q: Record<string, unknown>): Record<string, unknown> {
    const min = toBoundedNumber(q.minStock, 0, 10_000_000, true);
    const max = toBoundedNumber(q.maxStock, 0, 10_000_000, true);
    const stock = range(min, max);
    return stock ? { stock } : {};
}

/**
 * Sort keys. Each ends with `_id` in the same direction, so products that share a value (many share a price)
 * keep one fixed order and don't repeat or vanish between pages.
 *
 * `field` is the one sort field; `keyset` marks the sorts cursor paging supports. Those are on fields every
 * product has (name, price and date are required). Stock and discount have defaults but may be missing on old
 * documents, so they page by number only.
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

/** The Mongo sort for a ProductSort: its field, then `_id` the same way. */
export function toMongoSort(sort: KeysetSort): Record<string, 1 | -1> {
    return { [sort.field]: sort.direction, _id: sort.direction };
}

/** Full-text relevance, newest first among equals. */
export const RELEVANCE_SORT = Object.freeze({ score: { $meta: 'textScore' as const }, date: -1 as const, _id: -1 as const });

// ---- helpers ----

export function toList(value: unknown, max = 20): string[] {
    const raw: unknown[] = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
    return raw.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean).slice(0, max);
}

function range(min: number | undefined, max: number | undefined): { $gte?: number; $lte?: number } | null {
    if (min === undefined && max === undefined) return null;
    const out: { $gte?: number; $lte?: number } = {};
    if (min !== undefined) out.$gte = min;
    if (max !== undefined) out.$lte = max;
    return out;
}

function toBoundedNumber(value: unknown, min: number, max: number, integer = false): number | undefined {
    if (typeof value !== 'string' || value.trim() === '') return undefined;
    const num = Number(value);
    if (!Number.isFinite(num) || num < min || num > max) return undefined;
    return integer && !Number.isInteger(num) ? undefined : num;
}
