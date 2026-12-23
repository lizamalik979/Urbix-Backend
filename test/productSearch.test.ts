import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Product } from '../src/models/product.model.js';
import {
    SEARCH_VERSION,
    catalogSearchFilter,
    cleanSearchQuery,
    looksLikeSku,
    normaliseText,
    productSearchFields,
    searchRankStages
} from '../src/utils/productSearch.js';

describe('normaliseText', () => {
    test('lower-cases, drops apostrophes and accents, splits on punctuation', () => {
        assert.equal(normaliseText("Nanima's Harvest Orange"), 'nanimas harvest orange');
        assert.equal(normaliseText('  Crème-Brûlée  (500g) '), 'creme brulee 500g');
        assert.equal(normaliseText('Kala_Khatta/Candies'), 'kala khatta candies');
    });

    test('keeps other scripts, including their vowel signs', () => {
        assert.equal(normaliseText('मूंग दाल'), 'मूंग दाल');
    });

    test('non-strings are empty', () => {
        assert.equal(normaliseText(undefined), '');
        assert.equal(normaliseText(42), '');
    });
});

describe('productSearchFields', () => {
    test('distinct name words and upper-cased SKUs', () => {
        const fields = productSearchFields('Hill Harvest Agra Petha Harvest', [
            { sku: ' dmy-swt-01199-500g ' },
            { sku: 'DMY-SWT-01199-500G' },
            { sku: '' },
            {},
            null
        ]);
        assert.deepEqual(fields, {
            v: SEARCH_VERSION,
            name: 'hill harvest agra petha harvest',
            tokens: ['hill', 'harvest', 'agra', 'petha'],
            skus: ['DMY-SWT-01199-500G'],
            skuText: 'DMY-SWT-01199-500G'
        });
    });

    test('missing name and variants', () => {
        assert.deepEqual(productSearchFields(undefined, undefined), { v: SEARCH_VERSION, name: '', tokens: [], skus: [], skuText: '' });
    });
});

describe('cleanSearchQuery / looksLikeSku', () => {
    test('trims, collapses spaces and caps the length', () => {
        assert.equal(cleanSearchQuery('  hill   harvest \n'), 'hill harvest');
        assert.equal(cleanSearchQuery('x'.repeat(150)).length, 100);
        assert.equal(cleanSearchQuery(['a']), '');
    });

    test('one word with a digit looks like a SKU', () => {
        assert.equal(looksLikeSku('DMY-SWT-01199-500G'), true);
        assert.equal(looksLikeSku('01199'), true);
        assert.equal(looksLikeSku('harvest'), false);
        assert.equal(looksLikeSku('dmy 01199'), false);
        assert.equal(looksLikeSku('-01199'), false);
    });
});

describe('catalogSearchFilter', () => {
    test('every word must start a name word or be part of a SKU', () => {
        assert.deepEqual(catalogSearchFilter('village harv'), {
            $and: [
                { $or: [{ 'search.tokens': { $regex: '^village' } }, { 'search.skuText': { $regex: 'VILLAGE' } }] },
                { $or: [{ 'search.tokens': { $regex: '^harv' } }, { 'search.skuText': { $regex: 'HARV' } }] }
            ]
        });
    });

    test('a hyphenated word needs each part in the name, or the whole of it in a SKU', () => {
        assert.deepEqual(catalogSearchFilter('dmy-swt-01199'), {
            $and: [{
                $or: [
                    { $and: [
                        { 'search.tokens': { $regex: '^dmy' } },
                        { 'search.tokens': { $regex: '^swt' } },
                        { 'search.tokens': { $regex: '^01199' } }
                    ] },
                    { 'search.skuText': { $regex: 'DMY-SWT-01199' } }
                ]
            }]
        });
    });

    test('regex characters are escaped', () => {
        const filter = catalogSearchFilter('a.b*') as { $and: { $or: Record<string, { $regex: string }>[] }[] };
        assert.equal(filter.$and[0].$or.at(-1)?.['search.skuText'].$regex, 'A\\.B\\*');
    });

    test('repeated words are matched once', () => {
        const filter = catalogSearchFilter('dal dal') as { $and: unknown[] };
        assert.equal(filter.$and.length, 1);
    });

    test('nothing searchable is null', () => {
        assert.equal(catalogSearchFilter('!!! ---'), null);
        assert.equal(catalogSearchFilter(''), null);
    });

    test('different queries give different cache keys (no RegExp objects)', () => {
        assert.notEqual(JSON.stringify(catalogSearchFilter('harv')), JSON.stringify(catalogSearchFilter('dal')));
    });
});

describe('searchRankStages', () => {
    test('ranks SKU, then name matches, then the rest; newest among equals', () => {
        const [addFields, sort] = searchRankStages("Nanima's Harvest") as [
            { $addFields: { _searchRank: { $switch: { branches: { then: number }[]; default: number } } } },
            { $sort: Record<string, number> }
        ];
        const { branches, default: rest } = addFields.$addFields._searchRank.$switch;
        assert.deepEqual(branches.map((b) => b.then), [0, 1, 2, 3, 4]);
        assert.equal(rest, 5);
        assert.deepEqual(sort.$sort, { _searchRank: 1, date: -1, _id: -1 });
        const text = JSON.stringify(branches);
        assert.ok(text.includes('"NANIMA\'S HARVEST"'));
        assert.ok(text.includes('"nanimas harvest"'));
        assert.ok(text.includes('" nanimas harvest"'));
    });

    test('a query with no name words only ranks by SKU', () => {
        const [addFields] = searchRankStages('---') as [{ $addFields: { _searchRank: { $switch: { branches: unknown[] } } } }];
        assert.equal(addFields.$addFields._searchRank.$switch.branches.length, 2);
    });
});

describe('Product model', () => {
    test('validate refreshes the search fields from name and variant SKUs', async () => {
        const product = new Product({
            name: 'Lotus Harvest Kala Khatta',
            price: 54,
            image: ['a.jpg'],
            category: 'Sweets & Chocolates',
            date: Date.now(),
            variants: [{ sku: 'dmy-swt-01192-200g', stock: 5 }]
        });
        await product.validate();
        assert.deepEqual(product.toObject().search, {
            v: SEARCH_VERSION,
            name: 'lotus harvest kala khatta',
            tokens: ['lotus', 'harvest', 'kala', 'khatta'],
            skus: ['DMY-SWT-01192-200G'],
            skuText: 'DMY-SWT-01192-200G'
        });

        product.name = 'Lotus Harvest Kala Khatta Candies';
        await product.validate();
        assert.deepEqual(product.toObject().search.tokens, ['lotus', 'harvest', 'kala', 'khatta', 'candies']);
    });

    test('a product loaded without its search fields still saves them', async () => {
        // Product.findById leaves `search` out (select: false); saving must still write it
        const product = Product.hydrate(
            { _id: '64b7f0c2a1b2c3d4e5f60718', name: 'Hill Harvest Agra Petha', price: 99, image: ['a.jpg'], category: 'Sweets', date: 1 },
            { search: 0 }
        );
        product.name = 'Hill Harvest Agra Petha Classic';
        await product.validate();
        const delta = JSON.stringify(product.$__delta());
        assert.ok(delta.includes('"search"'), delta);
        assert.ok(delta.includes('classic'), delta);
    });
});
