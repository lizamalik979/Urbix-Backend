import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { offerFilters } from '../src/utils/productListFilters.js';

describe('offerFilters', () => {
    test('no params, no filter', () => {
        assert.deepEqual(offerFilters({}), {});
    });

    test('bestseller true and false', () => {
        assert.deepEqual(offerFilters({ bestseller: 'true' }), { bestseller: true });
        assert.deepEqual(offerFilters({ bestseller: 'false' }), { bestseller: false });
        assert.deepEqual(offerFilters({ bestseller: 'yes' }), {});
    });

    test('minRating within 1-5', () => {
        assert.deepEqual(offerFilters({ minRating: '4' }), { ratingAverage: { $gte: 4 } });
        assert.deepEqual(offerFilters({ minRating: '3.5' }), { ratingAverage: { $gte: 3.5 } });
        for (const bad of ['0', '6', 'abc', '', ['4']]) {
            assert.deepEqual(offerFilters({ minRating: bad }), {}, `minRating=${JSON.stringify(bad)}`);
        }
    });

    test('minDiscount matches the product discount or an active variant', () => {
        assert.deepEqual(offerFilters({ minDiscount: '25' }), {
            $or: [
                { discount: { $gte: 25 } },
                { variants: { $elemMatch: { status: 'active', discountPercent: { $gte: 25 } } } }
            ]
        });
        for (const bad of ['0', '101', '-5', 'x']) {
            assert.deepEqual(offerFilters({ minDiscount: bad }), {}, `minDiscount=${bad}`);
        }
    });

    test('combines', () => {
        const filter = offerFilters({ bestseller: 'true', minRating: '4', minDiscount: '1' });
        assert.equal(filter.bestseller, true);
        assert.deepEqual(filter.ratingAverage, { $gte: 4 });
        assert.ok(Array.isArray(filter.$or));
    });
});
