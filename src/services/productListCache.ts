import { createTtlCache } from '../utils/ttlCache.js';

/**
 * Caches behind GET /product/list and GET /product/stats, keyed by the Mongo filter.
 *
 * The storefront asks for the same few listings over and over (each category, each price bound), and each used
 * to run countDocuments on every request. Counts are kept for 60 s (PRODUCT_COUNT_TTL_MS). Any write to a product
 * in this process clears them (hooks in product.model.ts); other processes catch up when their entries expire.
 */
const ttlMs = Math.max(0, Number(process.env.PRODUCT_COUNT_TTL_MS) || 60_000);

/** Number of products matching a filter. */
export const productCounts = createTtlCache<number>({ ttlMs });

/** Whether any product matches a full-text search (if not, the list falls back to a name match). */
export const textSearchHits = createTtlCache<boolean>({ ttlMs });

export function clearProductListCache(): void {
    productCounts.clear();
    textSearchHits.clear();
}

/** A stable cache key for a filter built by productListFilter (plain objects, arrays, strings and numbers). */
export const filterKey = (filter: Record<string, unknown>): string => JSON.stringify(filter);
