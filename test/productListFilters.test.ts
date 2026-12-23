import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { SQL } from 'drizzle-orm';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { offerFilters, productListFilter, stockFilter, whereAll } from '../src/utils/productListFilters.js';

/**
 * The SQL the list filters produce. What they select is checked against a database in
 * test/db/productsList.test.ts; these pin down which conditions a query string turns into.
 */
const dialect = new MySqlDialect();
const render = (conditions: SQL[]) => {
    const where = whereAll(conditions);
    if (!where) return null;
    const { sql, params } = dialect.sqlToQuery(where);
    return { sql, params };
};

describe('offerFilters', () => {
    test('no params, no filter', () => {
        assert.deepEqual(offerFilters({}), []);
    });

    test('bestseller true and false', () => {
        assert.deepEqual(render(offerFilters({ bestseller: 'true' })), { sql: '`products`.`bestseller` = ?', params: [true] });
        assert.deepEqual(render(offerFilters({ bestseller: 'false' }))?.params, [false]);
        assert.deepEqual(offerFilters({ bestseller: 'yes' }), []);
    });

    test('minRating within 1-5', () => {
        assert.deepEqual(render(offerFilters({ minRating: '4' })), { sql: '`products`.`rating_average` >= ?', params: [4] });
        assert.deepEqual(render(offerFilters({ minRating: '3.5' }))?.params, [3.5]);
        for (const bad of ['0', '6', 'abc', '', ['4']]) {
            assert.deepEqual(offerFilters({ minRating: bad }), [], `minRating=${JSON.stringify(bad)}`);
        }
    });

    test('minDiscount matches the product discount or an active variant (max_active_variant_discount)', () => {
        assert.deepEqual(render(offerFilters({ minDiscount: '25' })), {
            sql: '(`products`.`discount` >= ? or `products`.`max_active_variant_discount` >= ?)',
            params: [25, 25]
        });
        for (const bad of ['0', '101', '-5', 'x']) {
            assert.deepEqual(offerFilters({ minDiscount: bad }), [], `minDiscount=${bad}`);
        }
    });

    test('combines', () => {
        const filter = offerFilters({ bestseller: 'true', minRating: '4', minDiscount: '1' });
        assert.equal(filter.length, 3);
        assert.deepEqual(render(filter)?.params, [true, 4, 1, 1]);
    });
});

describe('productListFilter', () => {
    test('categories match exactly (byte for byte), with a plain IN for the index', () => {
        assert.deepEqual(render(productListFilter({ category: 'Protein, Snacks' })), {
            sql: '(`products`.`category` in (?, ?) and `products`.`category` COLLATE utf8mb4_bin in (?, ?))',
            params: ['Protein', 'Snacks', 'Protein', 'Snacks']
        });
        assert.match(render(productListFilter({ subCategory: ['Chips'] }))!.sql, /`sub_category` COLLATE utf8mb4_bin in/);
    });

    test('price range ignores invalid bounds', () => {
        assert.deepEqual(render(productListFilter({ minPrice: '10', maxPrice: 'abc' })), { sql: '`products`.`price` >= ?', params: [10] });
        assert.deepEqual(render(productListFilter({ minPrice: '10', maxPrice: '99' }))?.params, [10, 99]);
        assert.deepEqual(productListFilter({ minPrice: '-1' }), []);
    });

    test('stock range', () => {
        assert.deepEqual(render(stockFilter({ maxStock: '0' })), { sql: '`products`.`stock` <= ?', params: [0] });
        assert.deepEqual(render(stockFilter({ minStock: '1', maxStock: '10' })), {
            sql: '(`products`.`stock` >= ? and `products`.`stock` <= ?)',
            params: [1, 10]
        });
        for (const bad of ['-1', '1.5', 'x', '']) {
            assert.deepEqual(stockFilter({ minStock: bad }), [], bad);
        }
    });

    test('combined filter, and none', () => {
        const conditions = productListFilter({ category: 'Protein,Snacks', minPrice: '10', maxPrice: 'abc', bestseller: 'true', minStock: '11' });
        assert.equal(conditions.length, 4);
        assert.deepEqual(render(conditions)?.params, ['Protein', 'Snacks', 'Protein', 'Snacks', 10, true, 11]);
        assert.deepEqual(productListFilter({}), []);
        assert.equal(whereAll([]), undefined);
    });
});
