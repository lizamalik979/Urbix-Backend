/**
 * Product create / update / discount / delete, product detail and the edit form, catalogue stats and product
 * insights on MySQL: responses, what is stored (derived search columns and terms included), and row locking.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp, type TestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { withTransaction } from '../../src/db/tx.js';
import { products, productSearchTerms } from '../../src/db/schema/products.js';
import { categories, reviews, subCategories } from '../../src/db/schema/catalog.js';
import { orderItems, orders, payments } from '../../src/db/schema/commerce.js';
import { SEARCH_VERSION } from '../../src/utils/productSearch.js';


const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const IMAGES = ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'];

let adminUser: TestUser | null = null;
let shopperUser: TestUser | null = null;
const admin = async () => (adminUser ??= await createTestAdmin());
const shopper = async () => (shopperUser ??= await createTestUser());

const post = async (path: string, body: unknown) => api.post(`/api/v1/product${path}`, body, { token: (await admin()).adminToken });

const variantBody = (over: Record<string, unknown> = {}) => ({
    optionValues: { Weight: '150 g' },
    status: 'active',
    isDefault: true,
    images: [IMAGES[0]],
    sellingPrice: 45,
    mrp: 50,
    stock: 10,
    sku: 'TEA-150',
    ...over,
});

const newProductBody = (over: Record<string, unknown> = {}) => ({
    name: '  Masala Chai  ',
    description: 'Spiced tea',
    price: '120',
    category: 'Beverages',
    images: IMAGES,
    ...over,
});

const createProduct = async (over: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const res = await post('/add', newProductBody(over));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data;
};

const termsOf = async (productId: string) =>
    (await db.select().from(productSearchTerms).where(eq(productSearchTerms.productId, productId)).orderBy(asc(productSearchTerms.kind), asc(productSearchTerms.value)))
        .map((t) => `${t.kind}:${t.value}`);

const storedRow = async (productId: string) => (await db.select().from(products).where(eq(products._id, productId)))[0];

const FULL_KEYS = [
    '_id', 'name', 'description', 'price', 'image', 'category', 'subCategory', 'attributes', 'variantImages', 'variantPrices',
    'variants', 'specifications', 'sizes', 'stock', 'sizeStock', 'bestseller', 'date', 'discount', 'ratingAverage', 'ratingCount',
    'createdAt', 'updatedAt',
];

let categorySeeded: Promise<void> | null = null;
const seedCategory = () =>
    (categorySeeded ??= (async () => {
        const categoryId = newId();
        await db.insert(categories).values({ _id: categoryId, name: 'Beverages', slug: 'beverages' });
        await db.insert(subCategories).values([
            { categoryId, position: 0, name: 'Green Tea', slug: 'green-tea' },
            { categoryId, position: 1, name: 'Chips & Crisps', slug: 'chips-crisps' },
        ]);
    })());

// ---- POST /product/add ----

test('add: admins only', opts, async () => {
    assert.equal((await api.post('/api/v1/product/add', newProductBody())).status, 401);
    const res = await api.post('/api/v1/product/add', newProductBody(), { token: (await shopper()).adminToken });
    assert.equal(res.status, 403);
});

test('add: validation errors', opts, async () => {
    const cases: [Record<string, unknown>, number, RegExp][] = [
        [{ name: '' }, 400, /name is required/],
        [{ price: '' }, 400, /price is required/],
        [{ price: '-1' }, 400, /price must be at least 0/],
        [{ category: undefined }, 400, /category is required/],
        [{ images: [] }, 400, /At least one image is required/],
        [{ images: ['ftp://x/a.jpg'] }, 400, /must start with http/],
        [{ attributes: '{bad' }, 400, /Invalid JSON format for attributes/],
        [{ subCategory: 'Herbal' }, 400, /Category 'Beverages' doesn't exist/],
    ];
    for (const [over, status, message] of cases) {
        const res = await post('/add', newProductBody(over));
        assert.equal(res.status, status, JSON.stringify(over));
        assert.match(res.body.message, message, JSON.stringify(over));
    }
    assert.equal((await db.select().from(products)).length, 0, 'nothing stored');
});

test('add: stores the product with its derived search columns and terms', opts, async () => {
    const product = await createProduct({ bestseller: 'true', discount: '10', stock: '7', specifications: { weight: '250', ingredients: 'Tea, Cardamom, tea' } });
    assert.deepEqual(Object.keys(product), FULL_KEYS);
    assert.match(product._id, /^[0-9a-f]{24}$/);
    assert.equal(product.name, 'Masala Chai');
    assert.equal(product.price, 120);
    assert.equal(product.stock, 7);
    assert.equal(product.bestseller, true);
    assert.equal(product.subCategory, '');
    assert.deepEqual(product.image, IMAGES);
    assert.deepEqual(product.specifications, { weight: 250, weightUnit: 'g', servings: '', shelfLife: '', ingredients: ['Tea', 'Cardamom'], benefits: [] });
    assert.deepEqual(product.sizeStock, {});
    assert.match(product.createdAt, /Z$/);

    const row = await storedRow(product._id);
    assert.equal(row.searchVersion, SEARCH_VERSION);
    assert.equal(row.searchName, 'masala chai');
    assert.equal(row.searchSkuText, '');
    assert.equal(row.maxActiveVariantDiscount, 0);
    assert.deepEqual(await termsOf(product._id), ['token:chai', 'token:masala']);
});

test('add: variants set price and stock; SKUs must be unique across the catalogue (any case)', opts, async () => {
    const attributes = [{ name: 'Weight', values: ['150 g', '250 g'] }];
    const product = await createProduct({
        name: 'Assam Tea',
        attributes,
        variants: [variantBody(), variantBody({ optionValues: { Weight: '250 g' }, isDefault: false, sellingPrice: 70, mrp: 100, stock: 5, sku: 'tea-250' })],
    });
    assert.equal(product.price, 45);
    assert.equal(product.stock, 15);
    assert.equal(product.variants.length, 2);
    assert.equal(product.variants[1].discountPercent, 30);
    const row = await storedRow(product._id);
    assert.equal(row.searchSkuText, 'TEA-150 TEA-250');
    assert.equal(row.maxActiveVariantDiscount, 30);
    assert.deepEqual(await termsOf(product._id), ['sku:TEA-150', 'sku:TEA-250', 'token:assam', 'token:tea']);

    const clash = await post('/add', newProductBody({ name: 'Other', attributes, variants: [variantBody({ sku: 'Tea-250' })] }));
    assert.equal(clash.status, 400);
    assert.match(clash.body.message, /SKU "Tea-250" is already used by "Assam Tea"/);
    assert.deepEqual(clash.body.errors, [{ index: 0, field: 'sku', message: 'SKU "Tea-250" is already used by "Assam Tea"' }]);
});

test('add: sub-category by name (any case) or slug, stored by its name', opts, async () => {
    await seedCategory();
    const byName = await createProduct({ name: 'Sencha', subCategory: 'green tea' });
    assert.equal(byName.subCategory, 'Green Tea');
    const bySlug = await createProduct({ name: 'Crisps', subCategory: 'chips-crisps' });
    assert.equal(bySlug.subCategory, 'Chips & Crisps');
    const unknown = await post('/add', newProductBody({ subCategory: 'Coffee' }));
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.message, "'Coffee' is not a sub-category of 'Beverages'. Add it to the category first.");
});

// ---- POST /product/update ----

test('update: id, existence and validation', opts, async () => {
    const bad = await post('/update', { id: 'nope', name: 'x' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.message, 'Invalid Product ID');
    const missing = await post('/update', { id: newId(), name: 'x' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.message, 'Product not found');
    const product = await createProduct({ name: 'Validation Tea' });
    const invalid = await post('/update', { id: product._id, price: 'abc' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.message, 'price must be a number');
    const noImages = await post('/update', { id: product._id, images: [] });
    assert.equal(noImages.status, 400);
    assert.equal(noImages.body.message, 'At least one product image is required');
});

test('update: fields, derived search data, and the sub-category follows the category', opts, async () => {
    await seedCategory();
    const product = await createProduct({ name: 'Rename Me', subCategory: 'Green Tea' });
    const res = await post('/update', { productId: product._id.toUpperCase(), name: 'Kashmiri Kahwa', price: 150, discount: 5, bestseller: 'true' });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Product Updated Successfully');
    assert.deepEqual(Object.keys(res.body.data), FULL_KEYS);
    assert.equal(res.body.data.name, 'Kashmiri Kahwa');
    assert.equal(res.body.data.price, 150);
    assert.equal(res.body.data.subCategory, 'Green Tea');
    assert.equal(res.body.data.createdAt, product.createdAt);
    assert.ok(res.body.data.updatedAt >= product.updatedAt);
    assert.equal((await storedRow(product._id)).searchName, 'kashmiri kahwa');
    assert.deepEqual(await termsOf(product._id), ['token:kahwa', 'token:kashmiri']);

    const moved = await post('/update', { id: product._id, category: 'Snacks' });
    assert.equal(moved.body.data.subCategory, '');
});

test('update: variants replace, are re-checked when not sent, and own the stock', opts, async () => {
    const attributes = [{ name: 'Weight', values: ['150 g', '250 g'] }];
    const product = await createProduct({ name: 'Darjeeling', attributes, variants: [variantBody({ sku: 'DJ-150' })] });
    const replaced = await post('/update', {
        id: product._id,
        variants: [variantBody({ sku: 'DJ-150' }), variantBody({ optionValues: { Weight: '250 g' }, isDefault: false, sku: 'DJ-250', stock: 4, sellingPrice: 80, mrp: 80 })],
    });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.equal(replaced.body.data.stock, 14);
    assert.deepEqual(await termsOf(product._id), ['sku:DJ-150', 'sku:DJ-250', 'token:darjeeling']);

    const bareStock = await post('/update', { id: product._id, stock: 99 });
    assert.equal(bareStock.status, 400);
    assert.equal(bareStock.body.message, "This product's stock is set per variant. Restock its variants instead.");

    // Dropping the 250 g option drops that variant (and its SKU from search)
    const narrowed = await post('/update', { id: product._id, attributes: [{ name: 'Weight', values: ['150 g'] }] });
    assert.equal(narrowed.status, 200);
    assert.deepEqual(narrowed.body.data.variants.map((v: { sku: string }) => v.sku), ['DJ-150']);
    assert.equal(narrowed.body.data.stock, 10);
    assert.deepEqual(await termsOf(product._id), ['sku:DJ-150', 'token:darjeeling']);
});

test('update: per-size stock', opts, async () => {
    const product = await createProduct({ name: 'Tee Shirt', sizes: ['S', 'M'], stock: '10' });
    assert.deepEqual(product.sizeStock, { S: 5, M: 5 });
    const res = await post('/update', { id: product._id, sizeStock: { S: 2, M: 3 } });
    assert.equal(res.body.data.stock, 5);
    assert.deepEqual(res.body.data.sizeStock, { S: 2, M: 3 });
    const bad = await post('/update', { id: product._id, sizeStock: { XL: 1 } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /isn't one of this product's sizes/);
    const fewer = await post('/update', { id: product._id, attributes: [{ name: 'Size', values: ['M'] }], sizes: ['M'] });
    assert.deepEqual(fewer.body.data.sizeStock, { M: 3 });
});

test('update: parallel updates leave name and search terms consistent', opts, async () => {
    const product = await createProduct({ name: 'Race Tea' });
    const namesSent = ['Alpha Leaf', 'Bravo Leaf', 'Charlie Leaf', 'Delta Leaf', 'Echo Leaf'];
    const results = await Promise.all(namesSent.map((name) => post('/update', { id: product._id, name })));
    for (const res of results) assert.equal(res.status, 200);
    const row = await storedRow(product._id);
    assert.ok(namesSent.includes(row.name));
    const [first] = row.name.toLowerCase().split(' ');
    assert.deepEqual(await termsOf(product._id), [`token:${first}`, 'token:leaf'].sort());
});

test('update: waits for a stock reservation holding the row, and keeps its stock change', opts, async () => {
    const attributes = [{ name: 'Weight', values: ['150 g'] }];
    const product = await createProduct({ name: 'Locked Tea', attributes, variants: [variantBody({ sku: 'LOCK-150', stock: 10 })] });
    let update: Promise<{ status: number; body: any }> | null = null;
    await withTransaction(async (tx) => {
        const [row] = await tx.select({ variants: products.variants }).from(products).where(eq(products._id, product._id)).for('update');
        update = post('/update', { id: product._id, name: 'Locked Tea Renamed' });
        await new Promise((r) => setTimeout(r, 150));
        const variants = row.variants.map((v) => ({ ...v, stock: v.stock - 3 }));
        await tx.update(products).set({ variants, stock: 7 }).where(eq(products._id, product._id));
    });
    const res = await update!;
    assert.equal(res.status, 200);
    assert.equal(res.body.data.name, 'Locked Tea Renamed');
    assert.equal(res.body.data.variants[0].stock, 7, 'the reservation made while the update waited is kept');
    assert.equal(res.body.data.stock, 7);
});

// ---- POST /product/discount ----

test('discount: sets and clamps, 404 and 400', opts, async () => {
    const product = await createProduct({ name: 'Discount Tea' });
    const res = await post('/discount', { id: product._id, discount: 25 });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Discount updated to 25% successfully');
    assert.equal(res.body.data.discount, 25);
    assert.deepEqual(Object.keys(res.body.data), FULL_KEYS);
    assert.equal((await post('/discount', { id: newId(), discount: 5 })).status, 404);
    const bad = await post('/discount', { id: product._id, discount: 150 });
    assert.equal(bad.status, 400);
    assert.equal((await post('/discount', { discount: 5 })).body.message, 'Invalid Product ID');
});

// ---- POST /product/single, GET /product/:id/edit ----

test('single: public, full product; 400 and 404', opts, async () => {
    const product = await createProduct({ name: 'Single Tea' });
    const res = await api.post('/api/v1/product/single', { productId: product._id });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Product Fetched Successfully');
    assert.deepEqual(res.body.data, product);
    assert.equal((await api.post('/api/v1/product/single', { id: newId() })).body.message, 'Product Not Found');
    const bad = await api.post('/api/v1/product/single', {});
    assert.equal(bad.status, 400);
    assert.equal(bad.body.message, 'Invalid product Id');
    assert.equal((await api.post('/api/v1/product/single', { id: 'xyz' })).status, 400);
});

test('edit form: admin only, never cached', opts, async () => {
    const product = await createProduct({ name: 'Edit Tea' });
    const res = await api.get(`/api/v1/product/${product._id}/edit`, { token: (await admin()).adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(res.body.data, product);
    assert.equal((await api.get(`/api/v1/product/${newId()}/edit`, { token: (await admin()).adminToken })).status, 404);
    assert.equal((await api.get('/api/v1/product/abc/edit', { token: (await admin()).adminToken })).status, 400);
    assert.equal((await api.get(`/api/v1/product/${product._id}/edit`)).status, 401);
});

// ---- POST /product/remove, /product/delete ----

test('remove: deletes the product and its search terms; 404 after; 400 for a bad id', opts, async () => {
    const product = await createProduct({ name: 'Remove Tea' });
    const reviewId = newId();
    await db.insert(reviews).values({ _id: reviewId, productId: product._id, userId: newId(), userName: 'R', rating: 4, comment: 'ok' });
    const res = await post('/remove', { id: product._id });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, {});
    assert.equal(res.body.message, 'Product Removed Successfully');
    assert.equal(await storedRow(product._id), undefined);
    assert.deepEqual(await termsOf(product._id), []);
    // Reviews are left as they were (as before)
    assert.equal((await db.select().from(reviews).where(eq(reviews._id, reviewId))).length, 1);
    const again = await post('/delete', { productId: product._id });
    assert.equal(again.status, 404);
    assert.equal(again.body.message, 'Product Not Found');
    assert.equal((await post('/remove', {})).body.message, 'Invalid ProductId');
});

// ---- GET /product/stats ----

test('stats: totals from the list filters, per category (exact names) with previews', opts, async () => {
    await testDb.truncate('product_search_terms', 'products');
    const insert = (name: string, category: string, price: number, stock: number, extra: Record<string, unknown> = {}) =>
        db.insert(products).values({ name, category, price, stock, image: [`https://cdn.example.com/${name}.jpg`], date: Date.now(), ...extra });
    await insert('Zeta', 'Snacks', 99.5, 0, { discount: 10 });
    await insert('Alpha', 'Snacks', 50, 5, { bestseller: true });
    await insert('beta', 'Snacks', 20, 50);
    await insert('Gamma', 'Snacks', 30, 3);
    await insert('Delta', 'Snacks', 40, 30);
    await insert('Odd', 'snacks', 10, 1, { image: [] });

    const res = await api.get('/api/v1/product/stats?lowStock=5', { token: (await admin()).adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.body.data.lowStock, 5);
    assert.deepEqual(res.body.data.totals, { all: 6, inStock: 2, lowStock: 3, outOfStock: 1, onSale: 1, bestseller: 1 });
    const [upper, lower] = res.body.data.byCategory;
    assert.deepEqual({ ...upper, preview: undefined }, {
        category: 'Snacks', total: 5, inStock: 2, lowStock: 2, outOfStock: 1, units: 88, minPrice: 20, maxPrice: 90, preview: undefined,
    });
    // Name order is byte order, as MongoDB sorted: upper case first
    assert.deepEqual(upper.preview.map((p: { name: string }) => p.name), ['Alpha', 'Delta', 'Gamma', 'Zeta']);
    assert.equal(upper.preview[0].image, 'https://cdn.example.com/Alpha.jpg');
    assert.match(upper.preview[0]._id, /^[0-9a-f]{24}$/);
    assert.deepEqual(lower, { category: 'snacks', total: 1, inStock: 0, lowStock: 1, outOfStock: 0, units: 1, minPrice: 10, maxPrice: 10, preview: [{ _id: lower.preview[0]._id, name: 'Odd' }] });
    assert.equal((await api.get('/api/v1/product/stats')).status, 401);
});

// ---- GET /product/insights/:productId ----

test('insights: sales, sizes, providers, months, recent orders, reviews and inventory', opts, async () => {
    const product = await createProduct({ name: 'Insight Tea', sizes: ['S', 'M'], stock: '20', discount: '10' });
    const userId = newId();
    const address = { shipFirstName: 'Asha', shipLastName: 'K', shipEmail: 'asha@example.test', shipPhone: '9999999999', shipStreet: '1 Road', shipCity: 'Pune', shipState: 'MH', shipZipcode: '411001', shipCountry: 'India' };
    const addOrder = async (over: Partial<typeof orders.$inferInsert>, lines: { quantity: number; price: number; size: string | null; productId?: string }[], provider?: 'Razorpay' | 'COD') => {
        const orderId = newId();
        await db.insert(orders).values({ _id: orderId, userId, subTotal: 0, grandTotal: 0, ...address, ...over });
        await db.insert(orderItems).values(lines.map((l, position) => ({
            orderId, position, productId: l.productId ?? product._id, quantity: l.quantity, priceAtTimeOfPurchase: l.price, size: l.size,
        })));
        if (provider) {
            await db.insert(payments).values({ orderId, userId, amount: 1, paymentProvider: provider, createdAt: new Date('2020-01-01T00:00:00Z') });
            await db.insert(payments).values({ orderId, userId, amount: 1, paymentProvider: 'Razorpay', createdAt: new Date('2021-01-01T00:00:00Z') });
        }
        return orderId;
    };
    const now = new Date();
    const paid = await addOrder({ fulfillmentStatus: 'Placed', paymentStatus: 'Paid', razorpayOrderId: 'order_1', createdAt: now }, [
        { quantity: 2, price: 100, size: 'S' },
        { quantity: 1, price: 100, size: 'M' },
        { quantity: 9, price: 1, size: 'S', productId: newId() },
    ]);
    await addOrder({ fulfillmentStatus: 'Delivered', paymentStatus: 'Unpaid', orderNumber: 'ORD-1', createdAt: new Date(now.getTime() - 1000) }, [{ quantity: 1, price: 90, size: null }], 'COD');
    await addOrder({ fulfillmentStatus: 'Cancelled', paymentStatus: 'Unpaid', createdAt: new Date(now.getTime() - 2000) }, [{ quantity: 5, price: 100, size: 'M' }]);
    await addOrder({ fulfillmentStatus: 'Pending', paymentStatus: 'Unpaid', createdAt: new Date('2001-05-01T00:00:00Z') }, [{ quantity: 1, price: 100, size: 'S' }]);
    await db.insert(reviews).values([
        { productId: product._id, userId: newId(), userName: 'A', rating: 5, comment: 'great', status: 'approved', createdAt: new Date('2024-01-02T00:00:00Z') },
        { productId: product._id, userId: newId(), userName: 'B', rating: 4.5, comment: 'good', createdAt: new Date('2024-01-03T00:00:00Z') },
        { productId: product._id, userId: newId(), userName: 'C', rating: 2, comment: 'meh', createdAt: new Date('2024-01-01T00:00:00Z') },
    ]);

    const token = (await admin()).adminToken;
    const res = await api.get(`/api/v1/product/insights/${product._id}`, { token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const { product: p, sales, inventory, reviews: r } = res.body.data;
    assert.equal(p._id, product._id);
    assert.equal(p.discountedPrice, 108);
    assert.deepEqual(
        { totalOrders: sales.totalOrders, totalUnitsOrdered: sales.totalUnitsOrdered, totalUnitsSold: sales.totalUnitsSold, pendingUnits: sales.pendingUnits, totalRevenue: sales.totalRevenue, potentialRevenue: sales.potentialRevenue },
        { totalOrders: 4, totalUnitsOrdered: 5, totalUnitsSold: 4, pendingUnits: 1, totalRevenue: 390, potentialRevenue: 490 },
    );
    assert.deepEqual(sales.statusBreakdown, { Placed: 1, Processing: 0, Shipped: 0, Delivered: 1, Cancelled: 1 });
    assert.deepEqual(sales.fulfillmentBreakdown, { Pending: 1, Placed: 1, Processing: 0, Shipped: 0, Delivered: 1, Cancelled: 1 });
    assert.deepEqual(sales.sizeBreakdown, { S: 3, M: 1, Standard: 1 });
    assert.deepEqual(sales.paymentBreakdown, {
        Razorpay: { count: 3, units: 9, revenue: 300 },
        Stripe: { count: 0, units: 0, revenue: 0 },
        COD: { count: 1, units: 1, revenue: 90 },
    });
    const month = now.toISOString().slice(0, 7);
    assert.deepEqual(sales.monthlySales.filter((m: { month: string }) => m.month === month), [{ month, units: 4, revenue: 390, orders: 2 }]);
    assert.ok(!sales.monthlySales.some((m: { month: string }) => m.month === '2001-05'));
    assert.equal(sales.recentOrders.length, 4);
    assert.deepEqual(sales.recentOrders[0], {
        orderId: paid, razorpayOrderId: 'order_1', orderNumber: null, date: now.toISOString(),
        customer: { name: 'Asha K', email: 'asha@example.test', phone: '9999999999', city: 'Pune', country: 'India' },
        sizes: 'S (x2), M (x1)', quantity: 3, subtotal: 300, status: 'Placed', paymentStatus: 'Paid', paymentMethod: 'Razorpay', payment: true,
    });
    assert.equal(sales.recentOrders[1].paymentMethod, 'COD');
    assert.equal(sales.recentOrders[1].sizes, 'Standard (x1)');
    assert.equal(sales.recentOrders[3].status, 'Pending');

    assert.deepEqual(inventory.sizeStock, { S: 10, M: 10 });
    assert.equal(inventory.currentStock, 20);
    assert.equal(inventory.stockStatus, 'In Stock');
    assert.equal(inventory.sellThroughRate, 20);
    // 4.5 rounds to even (4), as MongoDB's $round did
    assert.deepEqual(r.stats.breakdown, { 1: 0, 2: 1, 3: 0, 4: 1, 5: 1 });
    assert.equal(r.stats.totalReviews, 3);
    assert.equal(r.stats.averageRating, 3.8);
    assert.deepEqual(r.items.map((i: { userName: string }) => i.userName), ['B', 'A', 'C']);
    assert.deepEqual(Object.keys(r.items[0]), ['_id', 'userName', 'userId', 'rating', 'title', 'comment', 'verifiedPurchase', 'status', 'createdAt']);

    const viaBody = await api.post('/api/v1/product/insights', { productId: product._id }, { token });
    assert.equal(viaBody.status, 200);
    assert.equal((await api.get(`/api/v1/product/insights/${newId()}`, { token })).status, 404);
    assert.equal((await api.get('/api/v1/product/insights/zzz', { token })).body.message, 'Invalid Product ID');
});

test('insights: a product without orders or reviews', opts, async () => {
    const product = await createProduct({ name: 'Quiet Tea', stock: '0' });
    const res = await api.get(`/api/v1/product/insights/${product._id}`, { token: (await admin()).adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.sales.totalOrders, 0);
    assert.deepEqual(res.body.data.sales.recentOrders, []);
    assert.equal(res.body.data.inventory.stockStatus, 'Out of Stock');
    assert.equal(res.body.data.reviews.stats.averageRating, 0);
});
