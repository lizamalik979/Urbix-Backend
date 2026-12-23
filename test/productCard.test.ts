import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PRODUCT_CARD_FIELDS, PRODUCT_CARD_PROJECTION } from '../src/utils/productCard.js';
import { PRODUCT_SORTS } from '../src/utils/productListFilters.js';
import { cursorAfter } from '../src/utils/keysetPaging.js';

const ID = '64b7f0c2a1b2c3d4e5f60718';

describe('product card projection', () => {
    test('includes the main card fields', () => {
        for (const field of ['name', 'description', 'image', 'category', 'subCategory', 'bestseller', 'price']) {
            assert.equal(PRODUCT_CARD_PROJECTION[field], 1, field);
        }
    });

    test('includes the field of every cursor-paged sort, so a lean row can build the next cursor', () => {
        for (const [key, sort] of Object.entries(PRODUCT_SORTS)) {
            if (!sort.keyset) continue;
            assert.equal(PRODUCT_CARD_PROJECTION[sort.field], 1, `${key} sorts on ${sort.field}`);
            const row = { _id: ID, [sort.field]: sort.field === 'name' ? 'Tea' : 10 };
            assert.ok(cursorAfter(row, sort, key), key);
        }
    });

    test('leaves out internal and product-page-only fields', () => {
        const internal = [
            'variants.costPrice', 'variants.sku', 'variants.barcode', 'variants.hsnCode', 'variants.gstRate',
            'variants.nutrition', 'variants.specs', 'variants.dimensions', 'variants.warehouse',
            'specifications', 'sizeStock', 'variantImages', 'createdAt', 'updatedAt'
        ];
        for (const field of internal) assert.equal(PRODUCT_CARD_PROJECTION[field], undefined, field);
        // A whole-array include would bring every variant field back
        assert.ok(!(PRODUCT_CARD_FIELDS as readonly string[]).includes('variants'));
    });
});
