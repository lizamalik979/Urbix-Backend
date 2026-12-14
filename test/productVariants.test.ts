import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolveVariants, summarizeVariants, describeIssues, discountFromMrp } from '../src/utils/productVariants.js';
import { findVariant, getUnitPrice, getVariantListPrice } from '../src/utils/variantPricing.js';

const attributes = [
    { name: 'Weight', values: ['150 g', '250 g'] },
    { name: 'Flavour', values: ['Classic Salted', 'Peri Peri'] }
];
const images = ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'];

const variant = (over: Record<string, unknown> = {}) => ({
    optionValues: { Weight: '150 g', Flavour: 'Peri Peri' },
    title: '150 g / Peri Peri',
    status: 'active',
    isDefault: true,
    images: [images[1]],
    sellingPrice: 45,
    mrp: 50,
    stock: 10,
    ...over
});

const fields = (issues: { index: number; field: string }[]) => issues.map((i) => `${i.index}:${i.field}`);

describe('resolveVariants', () => {
    test('accepts a complete active variant and normalises every section', () => {
        const { variants, issues } = resolveVariants(
            [variant({
                gstRate: '12', hsnCode: '20052000', costPrice: '30', barcode: '8901234567890',
                netWeight: '150', netWeightUnit: 'g', shippingWeight: 170, dimensions: { length: 20, width: 5, height: 28 },
                packSize: 1, highlights: [' Crunchy ', ''], specs: [{ key: 'Shelf life', value: '6 months' }, { key: '', value: '' }],
                nutrition: { energyKcal: '540', protein: 6 }
            })],
            attributes, images
        );
        assert.deepEqual(issues, []);
        const v = variants[0];
        assert.equal(v.label, '150 g / Peri Peri');
        assert.deepEqual(v.options, [{ name: 'Weight', value: '150 g' }, { name: 'Flavour', value: 'Peri Peri' }]);
        assert.equal(v.price, 45);
        assert.equal(v.discountPercent, 10);
        assert.equal(v.gstRate, 12);
        assert.equal(v.costPrice, 30);
        assert.deepEqual(v.dimensions, { length: 20, width: 5, height: 28 });
        assert.deepEqual(v.highlights, ['Crunchy']);
        assert.deepEqual(v.specs, [{ key: 'Shelf life', value: '6 months' }]);
        assert.equal(v.nutrition.energyKcal, 540);
        assert.equal(v.nutrition.sugar, null);
    });

    test('active variants need options, price, stock and an image; drafts may be incomplete', () => {
        const incomplete = { optionValues: { Weight: '150 g' }, images: [], sellingPrice: '', stock: '', isDefault: false };
        const { issues } = resolveVariants(
            [variant(), { ...incomplete, status: 'active' }, { ...incomplete, status: 'draft' }],
            attributes, images
        );
        assert.deepEqual(fields(issues).sort(), ['1:imageIds', '1:optionValues.Flavour', '1:sellingPrice', '1:stock'].sort());
    });

    test('a blank selling price falls back to the product default price', () => {
        const { variants, issues } = resolveVariants([variant({ sellingPrice: '', mrp: '' })], attributes, images, { defaultPrice: 99 });
        assert.deepEqual(issues, []);
        assert.equal(variants[0].price, 99);
    });

    test('rejects selling price above MRP, negatives, bad GST/HSN and min > max order qty', () => {
        const { issues } = resolveVariants(
            [variant({ sellingPrice: 60, mrp: 50, costPrice: -1, gstRate: 7, hsnCode: '12', minOrderQty: 5, maxOrderQty: 2, stock: -3 })],
            attributes, images
        );
        assert.deepEqual(fields(issues).sort(), ['0:costPrice', '0:gstRate', '0:hsnCode', '0:maxOrderQty', '0:sellingPrice', '0:stock'].sort());
    });

    test('rejects duplicate combinations, duplicate SKUs and unknown option values', () => {
        const { issues } = resolveVariants(
            [
                variant({ sku: 'CH-150' }),
                variant({ sku: 'ch-150', isDefault: false }),
                variant({ optionValues: { Weight: '500 g', Flavour: 'Peri Peri' }, isDefault: false })
            ],
            attributes, images
        );
        assert.deepEqual(fields(issues).sort(), ['1:optionValues', '1:sku', '2:optionValues.Weight'].sort());
    });

    test('needs exactly one default, and it must be active', () => {
        const two = resolveVariants([variant(), variant({ optionValues: { Weight: '250 g', Flavour: 'Peri Peri' } })], attributes, images);
        assert.deepEqual(fields(two.issues), ['-1:isDefault']);
        const none = resolveVariants([variant({ isDefault: false })], attributes, images);
        assert.deepEqual(fields(none.issues), ['-1:isDefault']);
        const draftDefault = resolveVariants(
            [variant({ status: 'draft' }), variant({ isDefault: false, optionValues: { Weight: '250 g', Flavour: 'Peri Peri' } })],
            attributes, images
        );
        assert.deepEqual(fields(draftDefault.issues), ['0:isDefault']);
    });

    test('variants from older clients (no status, no isDefault) still save', () => {
        const legacy = { options: [{ name: 'Weight', value: '150 g' }, { name: 'Flavour', value: 'Peri Peri' }], label: '150 g / Peri Peri', sku: '', price: 40, stock: 3, images: [] };
        const { variants, issues } = resolveVariants([legacy], attributes, images);
        assert.deepEqual(issues, []);
        assert.equal(variants[0].status, 'active');
        assert.equal(variants[0].isDefault, true);
        assert.deepEqual(variants[0].images, [images[0]]);
        assert.equal(variants[0].title, '150 g / Peri Peri');
    });

    test('lenient mode drops variants whose options no longer fit and repairs the default', () => {
        const { variants, issues } = resolveVariants(
            [variant({ optionValues: { Weight: '1 kg', Flavour: 'Peri Peri' } }), variant({ isDefault: false, images: [] })],
            attributes, images, { strict: false }
        );
        assert.deepEqual(issues, []);
        assert.equal(variants.length, 1);
        assert.equal(variants[0].isDefault, true);
    });
});

test('summarizeVariants: cheapest active selling price, total stock', () => {
    const { variants } = resolveVariants(
        [variant({ sellingPrice: 45 }), variant({ isDefault: false, status: 'draft', sellingPrice: 10, optionValues: { Weight: '250 g', Flavour: 'Peri Peri' } })],
        attributes, images
    );
    assert.deepEqual(summarizeVariants(variants), { price: 45, stock: 20 });
});

test('describeIssues names the variant', () => {
    const msg = describeIssues([{ index: 0, field: 'sku', message: 'Taken' }, { index: 1, field: 'stock', message: 'x' }], [{ title: 'Big' }]);
    assert.equal(msg, 'Variant 1 (Big): Taken (and 1 more problem)');
});

test('discountFromMrp', () => {
    assert.equal(discountFromMrp(100, 80), 20);
    assert.equal(discountFromMrp(null, 80), 0);
    assert.equal(discountFromMrp(80, 90), 0);
});

describe('checkout pricing', () => {
    const product = {
        name: 'Chips',
        price: 40,
        discount: 10,
        attributes,
        variants: [
            { label: '150 g / Peri Peri', price: 45, mrp: 50, status: 'active', stock: 5 },
            { label: '250 g / Peri Peri', price: 70, status: 'active', stock: 5 },
            { label: '150 g / Classic Salted', price: 40, status: 'draft', stock: 5 },
            { label: '250 g / Classic Salted', price: 65, stock: 5 }
        ]
    };

    test('a variant with an MRP sells at its selling price', () => {
        assert.equal(getVariantListPrice(product, '150 g / Peri Peri'), 50);
        assert.equal(getUnitPrice(product, '150 g / Peri Peri'), 45);
    });

    test('a variant without an MRP keeps the product discount', () => {
        assert.equal(getUnitPrice(product, '250 g / Peri Peri'), 63);
    });

    test('draft variants are not for sale; variants stored before statuses are', () => {
        assert.equal(findVariant(product, '150 g / Classic Salted'), undefined);
        assert.equal(findVariant(product, '250 g / Classic Salted')?.price, 65);
    });
});

test('a variant keeps photos uploaded for it alone, and drops anything that is not an image URL', () => {
    const own = 'https://media.example.com/uploads/products/v2-front.jpg';
    const { variants, issues } = resolveVariants(
        [variant({ images: [own, images[0], 'javascript:alert(1)', own] })],
        attributes, images
    );
    assert.deepEqual(issues, []);
    assert.deepEqual(variants[0].images, [own, images[0]]);
});
