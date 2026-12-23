import type { SQL } from 'drizzle-orm';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { createTtlCache } from '../utils/ttlCache.js';

/**
 * Caches behind GET /product/list and GET /product/stats, keyed by the SQL condition.
 *
 * The storefront asks for the same few listings over and over (each category, each price bound), and each used
 * to run a COUNT on every request. Counts are kept for 60 s (PRODUCT_COUNT_TTL_MS). Every product write made
 * through the product controller clears them; writes elsewhere (stock reservations, imports) and other
 * processes catch up when the entries expire.
 */
const ttlMs = Math.max(0, Number(process.env.PRODUCT_COUNT_TTL_MS) || 60_000);

/** Number of products matching a condition. */
export const productCounts = createTtlCache<number>({ ttlMs });

/** Whether any product matches a full-text search (if not, the list falls back to a name match). */
export const textSearchHits = createTtlCache<boolean>({ ttlMs });

/** Call after writing products: list counts may have changed. */
export function clearProductListCache(): void {
    productCounts.clear();
    textSearchHits.clear();
}

const dialect = new MySqlDialect();

/** A stable cache key for a condition (undefined = every product): its SQL text and parameters. */
export const filterKey = (condition: SQL | undefined): string => {
    if (!condition) return '[]';
    const { sql, params } = dialect.sqlToQuery(condition);
    return JSON.stringify([sql, params]);
};
