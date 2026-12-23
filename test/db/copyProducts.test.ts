/** Copy area "products" against a real database: rows round-trip, verify passes, FULLTEXT search finds them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'bson';
import { eq, sql } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/tx.js';
import { IssueLog, RowWriter, memorySource } from '../../src/db/copy/framework.js';
import { productsArea, transformProduct } from '../../src/db/copy/products.js';
import { products, productSearchTerms } from '../../src/db/schema/products.js';
import { productSearchFields } from '../../src/utils/productSearch.js';

const testDb = useTestDatabase();

const variant = (sku: string, over: Record<string, unknown> = {}) => ({
    options: [{ name: 'Weight', value: '150g' }], label: '150g', title: '150g', sku, barcode: '', status: 'active',
    isDefault: true, position: 0, images: ['https://img/a.png'], price: 40, mrp: 50, costPrice: 20, discountPercent: 20,
    gstRate: 12, hsnCode: '2106', priceIncludesTax: true, stock: 7, lowStockThreshold: 5, trackInventory: true,
    allowBackorder: false, minOrderQty: 1, maxOrderQty: null, warehouse: '', netWeight: 150, netWeightUnit: 'g',
    shippingWeight: null, dimensions: { length: 1.5, width: null, height: null }, packSize: null,
    shortDescription: 'Crunchy — मसाला', highlights: ['Spicy'], specs: [{ key: 'Origin', value: 'India' }],
    nutrition: { energyKcal: 500, protein: 6.1, carbohydrates: null, sugar: null, fat: 30, saturatedFat: null, sodium: 0.7 },
    ...over,
});

const docs = (): Record<string, unknown>[] => {
    const a = [variant('CHP-001-150G'), variant('CHP-001-300G', { isDefault: false, position: 1, status: 'hidden', discountPercent: 35, stock: 3 })];
    return [
        {
            _id: new ObjectId('6b20ddca830c7ea65423d001'), name: 'Haldiram Masala Chips', description: 'Crispy potato chips with masala.',
            price: 40, image: ['https://img/a.png'], category: 'Chips and Namkeens', subCategory: 'Potato Chips',
            attributes: [{ name: 'Weight', values: ['150g', '300g'] }], variantImages: [], variantPrices: [], variants: a,
            specifications: { weight: 150, weightUnit: 'g', servings: '2', shelfLife: '6 months', ingredients: ['Potato', 'Oil'], benefits: [] },
            sizes: [], stock: 10, sizeStock: {}, bestseller: true, date: 1797316006888, discount: 5, ratingAverage: 4.2, ratingCount: 3,
            createdAt: new Date('2026-12-15T06:27:23.078Z'), updatedAt: new Date('2026-12-16T01:02:03.004Z'), __v: 0,
            search: productSearchFields('Haldiram Masala Chips', a),
        },
        {
            _id: new ObjectId('6b20ddca830c7ea65423d002'), name: 'Classic Cotton Tee', price: 499.99,
            image: [{ src: 'https://img/tee.png' }], category: 'Apparel', sizes: ['S', 'M'], sizeStock: new Map([['S', 4], ['M', 1]]),
            stock: 5, date: 1700000000000, createdAt: new Date('2024-01-01T00:00:00.000Z'), updatedAt: new Date('2024-01-02T00:00:00.000Z'),
        },
    ];
};

test('products copy into MySQL, read back exactly, and verify passes', { skip: testDb.skip }, async () => {
    const source = memorySource({ products: docs() });
    const issues = new IssueLog();
    const counts = await withTransaction(async (tx) => {
        const writer = new RowWriter(tx);
        await productsArea.copy({ source, writer, issues });
        await writer.flush();
        return writer.counts();
    });
    assert.deepEqual(issues.errors(), []);
    assert.deepEqual(counts, { products: 2, product_search_terms: 3 + 2 + 3 });

    // JSON columns and scalars round-trip exactly
    for (const doc of docs()) {
        const expected = transformProduct(doc, new IssueLog()).product;
        const [row] = await db.select().from(products).where(eq(products._id, expected._id));
        for (const key of Object.keys(expected) as Array<keyof typeof expected>) {
            assert.deepEqual(row[key], expected[key], `${expected._id} ${key}`);
        }
    }
    const terms = await db.select().from(productSearchTerms).where(eq(productSearchTerms.kind, 'sku'));
    assert.deepEqual(terms.map((t) => t.value).sort(), ['CHP-001-150G', 'CHP-001-300G']);

    const checks = await productsArea.verify({ source, exec: db });
    assert.ok(checks.length > 10);
    const failed = checks.filter((c) => String(c.expected) !== String(c.actual));
    assert.deepEqual(failed, []);

    // Shopper search ($text before): the FULLTEXT index finds a product by a word of its name
    const [found] = (await db.execute(
        sql`SELECT id FROM products WHERE MATCH(name, description, category) AGAINST (${'haldiram'} IN NATURAL LANGUAGE MODE)`,
    )) as unknown as [Array<{ id: string }>];
    assert.deepEqual(found.map((r) => r.id), ['6b20ddca830c7ea65423d001']);
});

test('verify notices a broken copy', { skip: testDb.skip }, async () => {
    await db.update(products).set({ stock: 999 }).where(eq(products._id, '6b20ddca830c7ea65423d002'));
    await db.execute(sql`UPDATE products SET variants = JSON_REMOVE(variants, '$[1]') WHERE id = '6b20ddca830c7ea65423d001'`);
    const checks = await productsArea.verify({ source: memorySource({ products: docs() }), exec: db });
    const failed = checks.filter((c) => String(c.expected) !== String(c.actual)).map((c) => c.name);
    assert.ok(failed.includes('total product stock'));
    assert.ok(failed.includes('variants'));
    assert.ok(failed.includes('total variant stock'));
});
