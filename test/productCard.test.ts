import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PRODUCT_CARD_COLUMNS, PRODUCT_CARD_FIELDS, toProductCard, type ProductCardRow } from '../src/utils/productCard.js';
import { PRODUCT_SORTS } from '../src/utils/productListFilters.js';
import { cursorAfter } from '../src/utils/keysetPaging.js';

const ID = '64b7f0c2a1b2c3d4e5f60718';

const row = (over: Partial<ProductCardRow> = {}): ProductCardRow => ({
    _id: ID,
    name: 'Tea',
    description: 'Green',
    image: ['a.jpg'],
    category: 'Beverages',
    subCategory: '',
    bestseller: false,
    price: 10,
    discount: 0,
    stock: 5,
    ratingAverage: 0,
    ratingCount: 0,
    date: 1,
    attributes: [],
    sizes: [],
    variantPrices: [],
    variants: [],
    ...over
});

describe('product card', () => {
    test('selects the main card fields and nothing internal', () => {
        const columns = Object.keys(PRODUCT_CARD_COLUMNS);
        for (const field of ['_id', 'name', 'description', 'image', 'category', 'subCategory', 'bestseller', 'price', 'variants']) {
            assert.ok(columns.includes(field), field);
        }
        for (const field of ['specifications', 'sizeStock', 'variantImages', 'createdAt', 'updatedAt', 'searchName', 'searchSkuText', 'maxActiveVariantDiscount']) {
            assert.ok(!columns.includes(field), field);
        }
    });

    test('includes the field of every cursor-paged sort, so a card can build the next cursor', () => {
        for (const [key, sort] of Object.entries(PRODUCT_SORTS)) {
            if (!sort.keyset) continue;
            const card = toProductCard(row());
            assert.ok(sort.field in card, `${key} sorts on ${sort.field}`);
            assert.ok(cursorAfter(card, sort, key), key);
        }
    });

    test('each variant keeps only its card fields (those it has)', () => {
        const card = toProductCard(row({
            variants: [
                { label: '150 g', options: [{ name: 'Weight', value: '150 g' }], status: 'active', isDefault: true, price: 45, mrp: 50, stock: 3, sku: 'SECRET', costPrice: 20, nutrition: {}, specs: [] },
                { label: '250 g' }
            ]
        }));
        assert.deepEqual(card.variants, [
            { label: '150 g', options: [{ name: 'Weight', value: '150 g' }], status: 'active', isDefault: true, price: 45, mrp: 50, stock: 3 },
            { label: '250 g' }
        ]);
        // A whole-array include would bring every variant field back
        assert.ok(!(PRODUCT_CARD_FIELDS as readonly string[]).includes('variants'));
    });
});
