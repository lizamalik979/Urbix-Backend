/**
 * The catalogue seed scripts on MySQL: seedDummyFood (CSV import of the DMY- catalogue, --dry-run, --remove)
 * and seedMarketplaceCatalog (create by exact name, refresh on re-run). Calls the scripts' functions against
 * the test database; the scripts only run main() when started directly.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { count, eq, like } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { products, productSearchTerms, type NewProductRow } from '../../src/db/schema/products.js';
import { categories } from '../../src/db/schema/catalog.js';
import { derivedProductColumns } from '../../src/db/productDerived.js';
import { findDummyProducts, importFile, removeDummies } from '../../src/scripts/seedDummyFood.js';
import { MARKETPLACE_CATALOG, seedMarketplaceProducts } from '../../src/scripts/seedMarketplaceCatalog.js';

const testDb = useTestDatabase();
const opts = { skip: testDb.skip };
const DUMMY_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../samples/dummy-food-products.csv');

const productCount = async () => (await db.select({ n: count() }).from(products))[0].n;

// Quiet the scripts' progress lines
const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
    const log = console.log;
    console.log = () => undefined;
    try { return await fn(); } finally { console.log = log; }
};

const otherProduct = (name: string, skus: string[]): NewProductRow => {
    const variants = skus.map((sku, i) => ({ sku, options: [{ name: 'Pack Size', value: `${i + 1} kg` }], status: 'active', price: 10 })) as unknown as NewProductRow['variants'];
    return { _id: newId(), name, category: 'Other', price: 10, image: ['https://example.com/x.jpg'], date: Date.now(), variants, ...derivedProductColumns(name, variants) };
};

test('seed:dummy-food --dry-run writes nothing', opts, async () => {
    assert.equal(await quietly(() => importFile(DUMMY_FILE, true)), true);
    assert.equal(await productCount(), 0);
    assert.equal((await db.select({ n: count() }).from(categories))[0].n, 0);
});

test('seed:dummy-food imports the dummy catalogue (creating categories); again skips it; --remove deletes only dummies', opts, async () => {
    assert.equal(await quietly(() => importFile(DUMMY_FILE, false)), true);
    const created = await productCount();
    assert.ok(created > 5, `created ${created}`);
    assert.ok((await db.select({ n: count() }).from(categories))[0].n > 0);
    const terms = await db.select({ n: count() }).from(productSearchTerms).where(like(productSearchTerms.value, 'DMY-%'));
    assert.ok(terms[0].n >= created);

    // Second run: everything already there
    assert.equal(await quietly(() => importFile(DUMMY_FILE, false)), true);
    assert.equal(await productCount(), created);

    // A real product with one dummy SKU, and one with lowercase "dmy-" SKUs, are not dummies
    await db.insert(products).values([
        otherProduct('Mixed Sku Product', ['DMY-XX-1', 'REAL-1']),
        otherProduct('Lowercase Sku Product', ['dmy-yy-1'])
    ]);
    const dummies = await findDummyProducts();
    assert.equal(dummies.length, created);

    assert.equal(await quietly(() => removeDummies(true)), created);
    assert.equal(await productCount(), created + 2);

    assert.equal(await quietly(() => removeDummies(false)), created);
    const left = await db.select({ name: products.name }).from(products);
    assert.deepEqual(left.map((p) => p.name).sort(), ['Lowercase Sku Product', 'Mixed Sku Product']);
    // Their search terms went with them (ON DELETE CASCADE); categories are kept
    assert.equal((await db.select({ n: count() }).from(productSearchTerms).where(like(productSearchTerms.value, 'DMY-BIS%')))[0].n, 0);
    assert.ok((await db.select({ n: count() }).from(categories))[0].n > 0);
});

test('seedMarketplaceCatalog creates by exact name, then refreshes', opts, async () => {
    await testDb.truncate('product_search_terms', 'products');
    const first = await quietly(() => seedMarketplaceProducts());
    assert.deepEqual(first, { created: MARKETPLACE_CATALOG.length, updated: 0 });
    const item = MARKETPLACE_CATALOG[0];
    const [row] = await db.select().from(products).where(eq(products.name, item.name));
    assert.equal(row.ratingAverage, item.ratingAverage);
    assert.deepEqual(row.attributes, item.attributes);
    assert.deepEqual(row.variants, []);
    assert.equal(row.searchName, derivedProductColumns(item.name, []).searchName);
    const terms = await db.select().from(productSearchTerms).where(eq(productSearchTerms.productId, row._id));
    assert.ok(terms.some((t) => t.kind === 'token' && t.value === 'sony'));

    await db.update(products).set({ stock: 1, price: 1 }).where(eq(products._id, row._id));
    const second = await quietly(() => seedMarketplaceProducts());
    assert.deepEqual(second, { created: 0, updated: MARKETPLACE_CATALOG.length });
    const [again] = await db.select().from(products).where(eq(products._id, row._id));
    assert.equal(again.stock, item.stock);
    assert.equal(again.price, item.price);
    assert.equal(await productCount(), MARKETPLACE_CATALOG.length);

    // The name match is case-sensitive, as it was in MongoDB
    const third = await quietly(() => seedMarketplaceProducts([{ ...item, name: item.name.toUpperCase() }]));
    assert.deepEqual(third, { created: 1, updated: 0 });
});
