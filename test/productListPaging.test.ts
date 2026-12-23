import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import type { SQL } from 'drizzle-orm';
import { createTtlCache } from '../src/utils/ttlCache.js';
import { cursorAfter, decodeCursor, encodeCursor, sqlAfter } from '../src/utils/keysetPaging.js';
import { PRODUCT_SORTS, productOrderBy, productSortKey, sortColumn } from '../src/utils/productListFilters.js';
import { products } from '../src/db/schema/products.js';
import { newId } from '../src/db/ids.js';
import { filterKey } from '../src/services/productListCache.js';
import { ApiError } from '../src/utils/ApiError.js';

const dialect = new MySqlDialect();
const render = (condition: SQL) => {
    const { sql, params } = dialect.sqlToQuery(condition);
    return { sql, params };
};

const ID = '64b7f0c2a1b2c3d4e5f60718';

describe('createTtlCache', () => {
    test('caches until the TTL passes', async () => {
        let clock = 0;
        let loads = 0;
        const cache = createTtlCache<number>({ ttlMs: 1000, now: () => clock });
        const load = async () => ++loads;

        assert.equal(await cache.get('k', load), 1);
        clock = 999;
        assert.equal(await cache.get('k', load), 1);
        clock = 1000;
        assert.equal(await cache.get('k', load), 2);
    });

    test('concurrent misses share one load', async () => {
        let loads = 0;
        const cache = createTtlCache<number>({ ttlMs: 1000 });
        const load = async () => { loads++; await new Promise((r) => setTimeout(r, 5)); return 7; };
        const results = await Promise.all([cache.get('k', load), cache.get('k', load), cache.get('k', load)]);
        assert.deepEqual(results, [7, 7, 7]);
        assert.equal(loads, 1);
    });

    test('clear() forgets values, and a load from before it is not stored', async () => {
        const cache = createTtlCache<string>({ ttlMs: 1000 });
        let release!: () => void;
        const slow = cache.get('k', () => new Promise((r) => { release = () => r('before write'); }));
        cache.clear();
        release();
        assert.equal(await slow, 'before write');
        assert.equal(cache.size, 0);
        assert.equal(await cache.get('k', async () => 'after write'), 'after write');
    });

    test('a failed load is not cached', async () => {
        const cache = createTtlCache<number>({ ttlMs: 1000 });
        await assert.rejects(cache.get('k', async () => { throw new Error('db down'); }));
        assert.equal(await cache.get('k', async () => 3), 3);
    });

    test('drops the oldest entry past maxEntries', async () => {
        const cache = createTtlCache<number>({ ttlMs: 1000, maxEntries: 2 });
        await cache.get('a', async () => 1);
        await cache.get('b', async () => 2);
        await cache.get('c', async () => 3);
        assert.equal(cache.size, 2);
        assert.equal(await cache.get('a', async () => 10), 10);
    });
});

describe('keyset cursors', () => {
    test('round trip', () => {
        const raw = encodeCursor({ sortKey: 'newest', value: 1700000000000, id: ID });
        assert.match(raw, /^[\w-]+$/);
        assert.deepEqual(decodeCursor(raw, 'newest'), { sortKey: 'newest', value: 1700000000000, id: ID });
    });

    test('empty or missing cursor is the first page', () => {
        assert.equal(decodeCursor(undefined, 'newest'), null);
        assert.equal(decodeCursor('', 'newest'), null);
    });

    test('garbage, wrong shapes and another sort are a 400', () => {
        const bad = [
            'not base64 json',
            ['a'],
            Buffer.from('{"s":"newest","v":1}').toString('base64url'),
            Buffer.from(`{"s":"newest","v":{"$gt":1},"id":"${ID}"}`).toString('base64url'),
            Buffer.from('{"s":"newest","v":1,"id":"nope"}').toString('base64url'),
            'x'.repeat(501)
        ];
        for (const raw of bad) {
            assert.throws(() => decodeCursor(raw, 'newest'), (e: unknown) => e instanceof ApiError && e.statusCode === 400, String(raw));
        }
        const priceCursor = encodeCursor({ sortKey: 'low-high', value: 99, id: ID });
        assert.throws(() => decodeCursor(priceCursor, 'newest'), /different sort/);
    });

    test('"after" condition follows the sort direction and breaks ties on the id', () => {
        const price = PRODUCT_SORTS['low-high'];
        assert.deepEqual(render(sqlAfter(sortColumn(price), products._id, price.direction, { sortKey: 'low-high', value: 99, id: ID })), {
            sql: '(`products`.`price` > ? or (`products`.`price` = ? and `products`.`id` > ?))',
            params: [99, 99, ID]
        });
        const newest = PRODUCT_SORTS.newest;
        assert.deepEqual(render(sqlAfter(sortColumn(newest), products._id, newest.direction, { sortKey: 'newest', value: 5, id: ID })), {
            sql: '(`products`.`date` < ? or (`products`.`date` = ? and `products`.`id` < ?))',
            params: [5, 5, ID]
        });
    });

    test('cursorAfter reads the sort field of the last row', () => {
        const sort = PRODUCT_SORTS['name-asc'];
        const raw = cursorAfter({ _id: ID, name: 'Whey' }, sort, 'name-asc');
        assert.deepEqual(decodeCursor(raw, 'name-asc'), { sortKey: 'name-asc', value: 'Whey', id: ID });
        assert.equal(cursorAfter(undefined, sort, 'name-asc'), null);
        assert.equal(cursorAfter({ _id: ID }, sort, 'name-asc'), null);
    });

    /** Pages through rows in memory the way listProducts does, applying the "after" condition by hand. */
    test('paging with ties never repeats or skips a row', () => {
        const rows = Array.from({ length: 23 }, (_, i) => ({
            _id: newId(),
            price: [100, 100, 100, 250, 250, 999][i % 6]
        }));
        const sort = PRODUCT_SORTS['low-high'];
        const ordered = [...rows].sort((a, b) => a.price - b.price || String(a._id).localeCompare(String(b._id)));

        const seen: string[] = [];
        let cursor: string | null = '';
        while (cursor !== null) {
            const after = decodeCursor(cursor, 'low-high');
            const remaining = after
                ? ordered.filter((r) => r.price > Number(after.value) || (r.price === after.value && String(r._id) > after.id))
                : ordered;
            const page = remaining.slice(0, 5);
            seen.push(...page.map((r) => String(r._id)));
            cursor = remaining.length > 5 ? cursorAfter(page.at(-1), sort, 'low-high') : null;
        }
        assert.deepEqual(seen, ordered.map((r) => String(r._id)));
    });
});

describe('product list sorts and filters', () => {
    test('every sort ends with the id in its own direction', () => {
        for (const [key, sort] of Object.entries(PRODUCT_SORTS)) {
            const parts = productOrderBy(sort).map((part) => render(part).sql);
            const dir = sort.direction === 1 ? 'asc' : 'desc';
            assert.equal(parts.length, 2, key);
            assert.match(parts[0], new RegExp(` ${dir}$`), key);
            assert.equal(parts[1], `\`products\`.\`id\` ${dir}`, key);
        }
    });

    test('cursor paging only on fields every product has', () => {
        const keyset = Object.entries(PRODUCT_SORTS).filter(([, s]) => s.keyset).map(([, s]) => s.field);
        assert.deepEqual([...new Set(keyset)].sort(), ['date', 'name', 'price']);
    });

    test('unknown sort keys are ignored, prototype keys included', () => {
        assert.equal(productSortKey('newest'), 'newest');
        assert.equal(productSortKey('nope'), null);
        assert.equal(productSortKey('toString'), null);
        assert.equal(productSortKey(['newest']), null);
    });

    test('count cache keys differ with the condition and its values', () => {
        const a = sqlAfter(products.price, products._id, 1, { sortKey: 'low-high', value: 1, id: ID });
        const b = sqlAfter(products.price, products._id, 1, { sortKey: 'low-high', value: 2, id: ID });
        assert.notEqual(filterKey(a), filterKey(b));
        assert.equal(filterKey(a), filterKey(sqlAfter(products.price, products._id, 1, { sortKey: 'low-high', value: 1, id: ID })));
        assert.equal(filterKey(undefined), '[]');
    });
});
