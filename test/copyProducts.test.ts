/** Copy area "products": the pure transforms (no database). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'bson';
import { IssueLog, copyToMemory } from '../src/db/copy/framework.js';
import { productsArea, transformProduct, maxActiveVariantDiscount } from '../src/db/copy/products.js';
import { productSearchFields, SEARCH_VERSION } from '../src/utils/productSearch.js';

const ID = '6b20ddca830c7ea65423d029';
const created = new Date('2026-12-15T06:27:23.078Z');

const variant = (over: Record<string, unknown> = {}) => ({
    options: [{ name: 'Pack Size', value: '500 g' }], label: '500 g', title: '500 g', sku: 'DMY-STG-00054-500G',
    barcode: '2000420000923', status: 'active', isDefault: true, position: 0, images: ['https://img/a.png'],
    price: 43, mrp: 50, costPrice: 29, discountPercent: 14, gstRate: 5, hsnCode: '1103', priceIncludesTax: true,
    stock: 189, lowStockThreshold: 5, trackInventory: true, allowBackorder: false, minOrderQty: 1, maxOrderQty: null,
    warehouse: '', netWeight: 500, netWeightUnit: 'g', shippingWeight: null,
    dimensions: { length: null, width: null, height: null }, packSize: null, shortDescription: '', highlights: [],
    specs: [], nutrition: { energyKcal: 373, protein: 12.5, carbohydrates: 74.9, sugar: 0.5, fat: 1, saturatedFat: 0.2, sodium: 1 },
    ...over,
});

const representative = (): Record<string, unknown> => {
    const variants = [variant(), variant({ sku: 'DMY-STG-00054-1KG', label: '1 kg', isDefault: false, position: 1, price: 80, discountPercent: 0, stock: 4 })];
    return {
        _id: new ObjectId(ID), name: 'Tamarind Foods Bombay Rava', description: 'Fine semolina.', price: 43,
        image: ['https://img/a.png'], category: 'Staples & Grains', attributes: [{ name: 'Pack Size', values: ['500 g', '1 kg'] }],
        variantImages: [], variantPrices: [], variants,
        specifications: { weight: 500, weightUnit: 'g', servings: '', shelfLife: '6 months', ingredients: ['Wheat semolina'], benefits: [] },
        sizes: [], stock: 193, sizeStock: {}, bestseller: true, date: 1797316006888, discount: 0, ratingAverage: 4.5,
        ratingCount: 2, __v: 0, createdAt: created, updatedAt: created,
        search: productSearchFields('Tamarind Foods Bombay Rava', variants),
    };
};

test('a current product becomes one row with its search terms and no issues', () => {
    const issues = new IssueLog();
    const doc = representative();
    const { product, terms } = transformProduct(doc, issues);
    assert.deepEqual(issues.issues, []);
    assert.equal(product._id, ID);
    assert.equal(product.name, 'Tamarind Foods Bombay Rava');
    assert.equal(product.subCategory, '');
    assert.equal(product.date, 1797316006888);
    assert.equal(product.stock, 193);
    assert.equal(product.bestseller, true);
    assert.deepEqual(product.variants, doc.variants);
    assert.deepEqual(product.attributes, doc.attributes);
    assert.deepEqual(product.specifications, doc.specifications);
    assert.deepEqual(product.image, ['https://img/a.png']);
    assert.equal(product.searchVersion, SEARCH_VERSION);
    assert.equal(product.searchName, 'tamarind foods bombay rava');
    assert.equal(product.searchSkuText, 'DMY-STG-00054-500G DMY-STG-00054-1KG');
    assert.equal(product.maxActiveVariantDiscount, 14);
    assert.deepEqual(product.createdAt, created);
    assert.ok(!('search' in product) && !('__v' in product));
    assert.deepEqual(terms, [
        { productId: ID, kind: 'token', value: 'tamarind' },
        { productId: ID, kind: 'token', value: 'foods' },
        { productId: ID, kind: 'token', value: 'bombay' },
        { productId: ID, kind: 'token', value: 'rava' },
        { productId: ID, kind: 'sku', value: 'DMY-STG-00054-500G' },
        { productId: ID, kind: 'sku', value: 'DMY-STG-00054-1KG' },
    ]);
});

test('a legacy product: Map sizeStock, object images, no variants / specifications / search / timestamps', () => {
    const issues = new IssueLog();
    const { product, terms } = transformProduct(
        {
            _id: new ObjectId(ID), name: "  Nanima's Harvest Orange ", price: 99,
            image: [{ src: 'https://img/x.png', alt: 'x' }, 'https://img/y.png'], category: 'Drinks',
            sizes: ['S', 'M'], sizeStock: new Map([['S', 3], ['M', 0]]), date: new Date(1700000000123),
        },
        issues,
    );
    assert.deepEqual(product.sizeStock, { S: 3, M: 0 });
    assert.deepEqual(product.image, [{ src: 'https://img/x.png', alt: 'x' }, 'https://img/y.png']);
    assert.deepEqual(product.sizes, ['S', 'M']);
    assert.deepEqual(product.variants, []);
    assert.deepEqual(product.attributes, []);
    assert.deepEqual(product.specifications, { weight: null, weightUnit: 'g', servings: '', shelfLife: '', ingredients: [], benefits: [] });
    assert.equal(product.name, "Nanima's Harvest Orange");
    assert.equal(product.description, '');
    assert.equal(product.stock, 50);
    assert.equal(product.discount, 0);
    assert.equal(product.bestseller, false);
    assert.equal(product.date, 1700000000123);
    assert.equal(product.maxActiveVariantDiscount, 0);
    assert.equal(product.searchName, 'nanimas harvest orange');
    assert.equal(product.searchSkuText, '');
    assert.deepEqual(product.createdAt, new ObjectId(ID).getTimestamp());
    assert.deepEqual(terms.map((t) => `${t.kind}:${t.value}`), ['token:nanimas', 'token:harvest', 'token:orange']);
    assert.deepEqual(issues.errors(), []);
    const fixed = issues.issues.map((i) => i.message);
    assert.ok(fixed.includes('search fields missing: computed'));
    assert.ok(fixed.some((m) => m.startsWith('name: surrounding spaces trimmed')));
    assert.ok(fixed.includes('date: a Date, stored as epoch milliseconds'));
    assert.ok(fixed.includes('createdAt missing: taken from the ID'));
});

test('variants missing fields get the model defaults; unknown nested fields are kept', () => {
    const issues = new IssueLog();
    const doc = { ...representative(), variants: [{ sku: 'abc-1', price: 10, stock: 2, extra: 'kept' }] };
    doc.search = productSearchFields(doc.name, doc.variants);
    const { product } = transformProduct(doc, issues);
    const [v] = product.variants as unknown as Array<Record<string, unknown>>;
    assert.equal(v.status, 'active');
    assert.equal(v.discountPercent, 0);
    assert.equal(v.lowStockThreshold, 5);
    assert.deepEqual(v.dimensions, { length: null, width: null, height: null });
    assert.equal((v.nutrition as Record<string, unknown>).energyKcal, null);
    assert.equal(v.extra, 'kept');
    assert.equal(v.sku, 'abc-1');
    assert.deepEqual(issues.issues, []);
});

test('duplicate SKUs give one search term; a stale search sub-document is recomputed', () => {
    const issues = new IssueLog();
    const doc = {
        ...representative(),
        variants: [variant({ sku: 'abc-1' }), variant({ sku: ' ABC-1 ', isDefault: false }), variant({ sku: '', status: 'draft' })],
        search: { v: 1, name: 'old', tokens: ['old'], skus: [], skuText: '' },
    };
    const { product, terms } = transformProduct(doc, issues);
    assert.deepEqual(terms.filter((t) => t.kind === 'sku').map((t) => t.value), ['ABC-1']);
    assert.equal(product.searchSkuText, 'ABC-1');
    assert.equal((product.variants as unknown[]).length, 3, 'every variant is kept');
    assert.deepEqual(issues.issues.map((i) => `${i.level} ${i.message}`), ['fixed search fields out of date: recomputed']);
});

test('only active variants count for the discount filter column', () => {
    assert.equal(maxActiveVariantDiscount([{ status: 'hidden', discountPercent: 50 }, { status: 'active', discountPercent: 20 }, { status: 'draft', discountPercent: 30 }]), 20);
    assert.equal(maxActiveVariantDiscount([]), 0);
});

test('bad data is reported as errors, never dropped or cut', async () => {
    const longSku = 'X'.repeat(300);
    const bad = {
        ...representative(),
        _id: new ObjectId('6b20ddca830c7ea65423d030'),
        name: 'N'.repeat(201),
        category: '',
        colour: 'red',
        image: [42],
        variants: [variant({ sku: longSku, stock: '5', status: 'retired' })],
        sizeStock: { S: 'many' },
    };
    const { counts, issues } = await copyToMemory(productsArea, { products: [representative(), bad] });
    assert.deepEqual(counts, { products: 2, product_search_terms: 6 + 2 });
    const errors = issues.filter((i) => i.level === 'error');
    const messages = errors.map((i) => `${i.table} ${i.message}`);
    const has = (part: string) => assert.ok(messages.some((m) => m.includes(part)), `expected an error containing ${part}: ${messages.join(' | ')}`);
    has('products name is 201 characters, the column holds 200');
    has('category is missing');
    has("colour: a field the model doesn't have");
    has('image[0]');
    has('variants[0].stock');
    has('variants[0].status');
    has('sizeStock.S');
    has('product_search_terms search sku');
    assert.ok(errors.every((i) => i.at.startsWith('6b20ddca830c7ea65423d030')));

    // The long values are kept whole in the rows (the copy stops on errors, it doesn't cut)
    const row = transformProduct(bad, new IssueLog());
    assert.equal(row.product.name.length, 201);
    assert.ok(row.terms.some((t) => t.value === longSku));
});

test('a product without _id, name, price or date is reported', () => {
    const issues = new IssueLog();
    transformProduct({ image: [], category: 'Drinks' }, issues);
    const messages = issues.errors().map((i) => i.message);
    for (const m of ['_id is missing', 'name is missing', 'price is missing', 'date is missing']) assert.ok(messages.includes(m), m);
});
