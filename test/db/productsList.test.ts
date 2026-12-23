/**
 * GET /product/list on MySQL: filters, sorts, the three paging modes, card vs full rows, shopper (FULLTEXT)
 * search with its name fallback, and the admin's catalogue search with its ranking.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp, type TestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { products, type NewProductRow, type ProductVariant } from '../../src/db/schema/products.js';
import { derivedProductColumns, saveProductSearchTerms } from '../../src/db/productDerived.js';
import { resolveVariants } from '../../src/utils/productVariants.js';
import { clearProductListCache } from '../../src/services/productListCache.js';


const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const IMAGES = ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'];
const WEIGHT = [{ name: 'Weight', values: ['150 g', '250 g'] }];

/** Inserts a product row as the app writes it (derived columns and search terms included). */
const insertProduct = async (over: Partial<NewProductRow> & { name: string }): Promise<string> => {
    const _id = newId();
    const row: NewProductRow = {
        _id,
        price: 10,
        image: IMAGES,
        category: 'General',
        date: Date.now(),
        stock: 10,
        ...over,
        ...derivedProductColumns(over.name, over.variants ?? []),
    };
    await db.insert(products).values(row);
    await saveProductSearchTerms(db, _id, row.name, row.variants ?? []);
    return _id;
};

const ids: Record<string, string> = {};
let admin: TestUser;
let shopper: TestUser;

const list = (query: string, token?: string) => api.get(`/api/v1/product/list?${query}`, token ? { token } : {});
const names = (res: { body: { data: Array<{ name: string }> } }) => res.body.data.map((p) => p.name);

/** Seeds the catalogue once, from the first test (root hooks give no order guarantee against the helpers' own). */
let seeding: Promise<void> | null = null;
const seed = () => (seeding ??= seedCatalogue());

const seedCatalogue = async () => {
    admin = await createTestAdmin();
    shopper = await createTestUser();
    const variants = resolveVariants(
        [
            { optionValues: { Weight: '150 g' }, status: 'active', isDefault: true, images: [IMAGES[0]], sellingPrice: 40, mrp: 50, stock: 60, sku: 'dmy-swt-01199-150g' },
            { optionValues: { Weight: '250 g' }, status: 'hidden', images: [IMAGES[1]], sellingPrice: 50, mrp: 100, stock: 40, sku: 'DMY-SWT-01199-250G' },
        ],
        WEIGHT,
        IMAGES,
    ).variants as unknown as ProductVariant[];
    assert.equal(variants.length, 2);

    // Inserted in this order, so ids ascend A < B < C < D < E (ties on price and date break on them)
    ids.A = await insertProduct({ name: 'Green Tea', description: 'Fresh leaves', category: 'Beverages', subCategory: 'Tea', price: 100, date: 1000, stock: 0, bestseller: true, ratingAverage: 4.5, ratingCount: 2 });
    ids.B = await insertProduct({ name: 'Masala Chips', description: 'Crunchy', category: 'Snacks', subCategory: 'Chips', price: 50, date: 2000, stock: 5, ratingAverage: 3, discount: 30 });
    ids.C = await insertProduct({ name: 'Peri Peri Chips', description: 'Hot', category: 'Snacks', price: 40, date: 3000, stock: 100, attributes: WEIGHT, variants, sizeStock: {}, specifications: { weight: 150, weightUnit: 'g', servings: '', shelfLife: '', ingredients: [], benefits: [] } });
    ids.D = await insertProduct({ name: 'Dark Chocolate', description: 'Rich cocoa', category: 'snacks', price: 250, date: 4000, stock: 12 });
    ids.E = await insertProduct({ name: "Nanima's Harvest Orange Candy", description: 'Sweet', category: 'Sweets', price: 10, date: 4000, stock: 3 });
    clearProductListCache();
};

describe('filters', () => {
    test('category and sub-category match exactly', opts, async () => {
        await seed();
        assert.deepEqual(names(await list('category=Snacks')), ['Peri Peri Chips', 'Masala Chips']);
        assert.deepEqual(names(await list('category=snacks')), ['Dark Chocolate']);
        assert.deepEqual(names(await list('category=Snacks,Sweets')), ["Nanima's Harvest Orange Candy", 'Peri Peri Chips', 'Masala Chips']);
        assert.deepEqual(names(await list('subCategory=Chips')), ['Masala Chips']);
    });

    test('price, bestseller, rating', opts, async () => {
        await seed();
        assert.deepEqual(names(await list('minPrice=40&maxPrice=100&sort=low-high')), ['Peri Peri Chips', 'Masala Chips', 'Green Tea']);
        assert.deepEqual(names(await list('minPrice=200&maxPrice=abc')), ['Dark Chocolate']);
        assert.deepEqual(names(await list('bestseller=true')), ['Green Tea']);
        assert.equal((await list('bestseller=false')).body.data.length, 4);
        assert.deepEqual(names(await list('minRating=4')), ['Green Tea']);
        assert.equal((await list('minRating=9')).body.data.length, 5, 'out of range is ignored');
    });

    test('discount: the product discount or an ACTIVE variant discount', opts, async () => {
        await seed();
        assert.deepEqual(names(await list('minDiscount=20')), ['Peri Peri Chips', 'Masala Chips']);
        // C's hidden variant has 50 %: it doesn't count
        assert.deepEqual(names(await list('minDiscount=40')), []);
        assert.deepEqual(names(await list('minDiscount=25')), ['Masala Chips']);
    });

    test('stock range', opts, async () => {
        await seed();
        assert.deepEqual(names(await list('maxStock=0')), ['Green Tea']);
        assert.deepEqual(names(await list('minStock=1&maxStock=10')), ["Nanima's Harvest Orange Candy", 'Masala Chips']);
        assert.equal((await list('minStock=1.5')).body.data.length, 5);
    });
});

describe('sorts and paging', () => {
    test('sorts end with the id', opts, async () => {
        await seed();
        // D and E share a date: the higher id first when newest
        assert.deepEqual(names(await list('sort=newest')), ["Nanima's Harvest Orange Candy", 'Dark Chocolate', 'Peri Peri Chips', 'Masala Chips', 'Green Tea']);
        assert.deepEqual(names(await list('sort=oldest')), ['Green Tea', 'Masala Chips', 'Peri Peri Chips', 'Dark Chocolate', "Nanima's Harvest Orange Candy"]);
        assert.deepEqual(names(await list('sort=high-low')), ['Dark Chocolate', 'Green Tea', 'Masala Chips', 'Peri Peri Chips', "Nanima's Harvest Orange Candy"]);
        assert.deepEqual(names(await list('sort=name-asc')), ['Dark Chocolate', 'Green Tea', 'Masala Chips', "Nanima's Harvest Orange Candy", 'Peri Peri Chips']);
        assert.deepEqual(names(await list('sort=stock-desc')), ['Peri Peri Chips', 'Dark Chocolate', 'Masala Chips', "Nanima's Harvest Orange Candy", 'Green Tea']);
        assert.deepEqual(names(await list('sort=discount-desc')).slice(0, 1), ['Masala Chips']);
    });

    test('cursor paging walks every product once, in order', opts, async () => {
        await seed();
        for (const sort of ['newest', 'oldest', 'low-high', 'high-low', 'name-asc', 'name-desc']) {
            const all = names(await list(`sort=${sort}`));
            const seen: string[] = [];
            let cursor = '';
            for (let i = 0; i < 10; i++) {
                const res = await list(`sort=${sort}&limit=2&cursor=${cursor}`);
                assert.equal(res.status, 200, sort);
                seen.push(...names(res));
                assert.equal(res.body.pagination.limit, 2);
                if (!res.body.pagination.hasNextPage) {
                    assert.equal(res.body.pagination.nextCursor, null);
                    break;
                }
                cursor = res.body.pagination.nextCursor;
            }
            assert.deepEqual(seen, all, sort);
        }
    });

    test('cursor errors and withTotal', opts, async () => {
        await seed();
        const bad = await list('cursor=garbage');
        assert.equal(bad.status, 400);
        assert.equal(bad.body.message, 'Invalid cursor');
        const first = await list('sort=low-high&limit=2&cursor=');
        const other = await list(`sort=newest&cursor=${first.body.pagination.nextCursor}`);
        assert.equal(other.status, 400);
        assert.match(other.body.message, /different sort/);
        const stock = await list('sort=stock-asc&cursor=');
        assert.equal(stock.status, 400);
        assert.match(stock.body.message, /Cursor paging supports/);
        const counted = await list('category=Snacks&cursor=&withTotal=true');
        assert.equal(counted.body.pagination.total, 2);
        assert.equal((await list('cursor=')).body.pagination.total, undefined);
    });

    test('numbered pages', opts, async () => {
        await seed();
        const res = await list('page=2&limit=2');
        assert.equal(res.status, 200);
        assert.equal(res.body.message, 'Products fetched successfully');
        assert.deepEqual(names(res), ['Peri Peri Chips', 'Masala Chips']);
        assert.deepEqual(res.body.pagination, { total: 5, page: 2, limit: 2, totalPages: 3, hasNextPage: true, currentPage: 2, pageSize: 2, maxPage: 2500 });

        const wrapped = await list('paginate=true&limit=4&page=2');
        assert.deepEqual(Object.keys(wrapped.body.data), ['products', 'total', 'totalPages', 'currentPage', 'pageSize']);
        assert.equal(wrapped.body.data.products.length, 1);
        assert.equal(wrapped.body.data.total, 5);

        const empty = await list('page=9&limit=2');
        assert.equal(empty.body.message, 'No products found');
        const tooDeep = await list('page=51&limit=100');
        assert.equal(tooDeep.status, 400);
        assert.match(tooDeep.body.message, /page can be at most 50 with limit=100/);
    });

    test('legacy list (no page, no cursor)', opts, async () => {
        await seed();
        const res = await list('');
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('deprecation'), 'true');
        assert.equal(res.body.message, 'Products Fetched Successfully');
        assert.equal(res.body.data.length, 5);
        assert.equal(res.body.pagination.truncated, false);
        assert.equal((await list('category=None')).body.message, 'Products list is empty');
    });
});

describe('card and full rows', () => {
    test('shoppers get card fields only', opts, async () => {
        await seed();
        for (const token of [undefined, shopper.token, 'not-a-token']) {
            const res = await list('category=Snacks', token);
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('cache-control'), null);
            const card = res.body.data[0];
            assert.equal(card._id, ids.C);
            for (const field of ['specifications', 'sizeStock', 'variantImages', 'createdAt', 'updatedAt', 'searchName', 'search', 'maxActiveVariantDiscount']) {
                assert.ok(!(field in card), field);
            }
            assert.deepEqual(Object.keys(card.variants[0]).sort(), [
                'allowBackorder', 'images', 'isDefault', 'label', 'mrp', 'netWeight', 'netWeightUnit', 'options', 'price', 'status', 'stock', 'trackInventory',
            ]);
        }
    });

    test('admins get full products, without the derived search columns', opts, async () => {
        await seed();
        const res = await list('category=Snacks', admin.token);
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        const full = res.body.data[0];
        assert.deepEqual(Object.keys(full), [
            '_id', 'name', 'description', 'price', 'image', 'category', 'subCategory', 'attributes', 'variantImages', 'variantPrices',
            'variants', 'specifications', 'sizes', 'stock', 'sizeStock', 'bestseller', 'date', 'discount', 'ratingAverage', 'ratingCount',
            'createdAt', 'updatedAt',
        ]);
        assert.equal(full.variants[0].sku, 'dmy-swt-01199-150g');
        assert.equal(full.specifications.weight, 150);
        assert.match(full.createdAt, /^\d{4}-\d\d-\d\dT.*Z$/);
    });
});

describe('shopper search (FULLTEXT)', () => {
    test('matches name, description and category words, as prefixes', opts, async () => {
        await seed();
        assert.deepEqual(names(await list('search=chips')).sort(), ['Masala Chips', 'Peri Peri Chips']);
        assert.deepEqual(names(await list('search=choc')), ['Dark Chocolate']);
        assert.deepEqual(names(await list('search=cocoa')), ['Dark Chocolate']);
        assert.deepEqual(names(await list('search=nanima')), ["Nanima's Harvest Orange Candy"]);
        // A plural also finds its singular
        assert.deepEqual(names(await list('search=candies')), ["Nanima's Harvest Orange Candy"]);
        assert.deepEqual(names(await list('search=sweets')), ["Nanima's Harvest Orange Candy"]);
    });

    test('ranks by relevance without a sort, newest first among equals; a sort wins', opts, async () => {
        await seed();
        // "peri" twice in C's name, "chips" in both B and C
        assert.deepEqual(names(await list('search=peri chips')), ['Peri Peri Chips', 'Masala Chips']);
        assert.deepEqual(names(await list('search=peri chips&sort=low-high')), ['Peri Peri Chips', 'Masala Chips']);
        assert.deepEqual(names(await list('search=peri chips&sort=oldest')), ['Masala Chips', 'Peri Peri Chips']);
        assert.deepEqual(names(await list('search=chips -masala')), ['Peri Peri Chips']);
    });

    test('combines with the filters and pages', opts, async () => {
        await seed();
        assert.deepEqual(names(await list('search=snacks&category=Snacks&page=1&limit=1')).length, 1);
        const res = await list('search=snacks&category=Snacks&page=1&limit=1');
        assert.equal(res.body.pagination.total, 2);
        const cursorRes = await list('search=chips&cursor=&limit=1&sort=name-asc');
        assert.deepEqual(names(cursorRes), ['Masala Chips']);
        assert.deepEqual(names(await list(`search=chips&limit=1&sort=name-asc&cursor=${cursorRes.body.pagination.nextCursor}`)), ['Peri Peri Chips']);
    });

    test('no full-text match falls back to part of the name, any case', opts, async () => {
        await seed();
        assert.deepEqual(names(await list('search=HOCOLAT')), ['Dark Chocolate']);
        assert.deepEqual(names(await list("search=a's harv")), ["Nanima's Harvest Orange Candy"]);
        assert.deepEqual(names(await list('search=50%25')), []);
        assert.deepEqual(names(await list('search=zzzz')), []);
    });
});

describe('catalogue search (admins)', () => {
    const catalog = (query: string) => list(`searchMode=catalog&search=${encodeURIComponent(query)}`, admin.token);

    test('every word must start a name word or be part of a SKU', opts, async () => {
        await seed();
        assert.deepEqual(names(await catalog('harv')), ["Nanima's Harvest Orange Candy"]);
        assert.deepEqual(names(await catalog('nanimas orange')), ["Nanima's Harvest Orange Candy"]);
        assert.deepEqual(names(await catalog('arvest')), []);
        assert.deepEqual(names(await catalog('01199')), ['Peri Peri Chips']);
        assert.deepEqual(names(await catalog('swt-01199')), ['Peri Peri Chips']);
        assert.deepEqual(names(await catalog('!!!')), []);
    });

    test('an exact SKU returns only that product', opts, async () => {
        await seed();
        assert.deepEqual(names(await catalog('dmy-swt-01199-250g')), ['Peri Peri Chips']);
    });

    test('ranks exact name, then name prefix, then words in order, then the rest', opts, async () => {
        await seed();
        await insertProduct({ name: 'Chips', category: 'Snacks', date: 10 });
        await insertProduct({ name: 'Chips Masala Extra', category: 'Snacks', date: 20 });
        try {
            // Chips (exact) · Chips Masala Extra (prefix) · Masala Chips, Peri Peri Chips (other matches, newest first)
            assert.deepEqual(names(await catalog('chips')), ['Chips', 'Chips Masala Extra', 'Peri Peri Chips', 'Masala Chips']);
            // "masala chips": exact · in order inside "Chips Masala Extra"? no: the other matches
            assert.deepEqual(names(await catalog('masala chips')), ['Masala Chips', 'Chips Masala Extra']);
            // A sort replaces the ranking
            assert.deepEqual(names(await catalog('chips').then(() => list('searchMode=catalog&search=chips&sort=oldest', admin.token))), ['Chips', 'Chips Masala Extra', 'Masala Chips', 'Peri Peri Chips']);
            const page = await list('searchMode=catalog&search=chips&page=1&limit=2', admin.token);
            assert.deepEqual(names(page), ['Chips', 'Chips Masala Extra']);
            assert.equal(page.body.pagination.total, 4);
        } finally {
            await db.delete(products).where(eqName('Chips'));
            await db.delete(products).where(eqName('Chips Masala Extra'));
            clearProductListCache();
        }
    });

    test('shoppers asking for catalogue mode get the full-text search', opts, async () => {
        await seed();
        assert.deepEqual(names(await list('searchMode=catalog&search=cocoa')), ['Dark Chocolate']);
        assert.deepEqual(names(await list('searchMode=catalog&search=cocoa', admin.token)), []);
    });
});

import { eq } from 'drizzle-orm';
const eqName = (name: string) => eq(products.name, name);
