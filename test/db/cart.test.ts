/**
 * The cart on MySQL (cart_items): cartData keeps its { productId: { label: quantity } } shape in the order lines
 * were first added; stock and option checks; quantity 0 removes a line; parallel adds can't exceed the stock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { cartItems } from '../../src/db/schema/commerce.js';
import { products, type NewProductRow, type ProductVariant } from '../../src/db/schema/products.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const createProduct = async (fields: Partial<NewProductRow> = {}) => {
    const _id = newId();
    await db.insert(products).values({ _id, name: 'Kurta', price: 999, image: ['a.jpg'], category: 'Clothing', date: Date.now(), ...fields });
    return _id;
};
const sized = (stock: number, sizeStock: Record<string, number> = {}) =>
    createProduct({ attributes: [{ name: 'Size', values: ['S', 'M', 'L'] }], stock, sizeStock });

const variant = (label: string, stock: number): ProductVariant => ({ options: [{ name: 'Weight', value: label }], label, stock, status: 'active' }) as ProductVariant;

const linesOf = (userId: string) =>
    db.select().from(cartItems).where(eq(cartItems.userId, userId)).orderBy(asc(cartItems.seq));

test('add: one unit at a time; cartData in first-added order; get returns the same', opts, async () => {
    const u = await createTestUser();
    const kurta = await sized(10);
    const tea = await createProduct({ name: 'Tea' }); // no options: the label is 'Standard'

    const r1 = await api.post('/api/v1/cart/add', { itemId: kurta, size: 'M' }, { token: u.token });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.message, 'Added To Cart');
    assert.deepEqual(r1.body.data, { [kurta]: { M: 1 } });
    await api.post('/api/v1/cart/add', { itemId: tea.toUpperCase(), size: 'Standard' }, { token: u.token });
    await api.post('/api/v1/cart/add', { itemId: kurta, size: 'S' }, { token: u.token });
    const r4 = await api.post('/api/v1/cart/add', { itemId: kurta, size: 'M' }, { token: u.token });
    assert.deepEqual(r4.body.data, { [kurta]: { M: 2, S: 1 }, [tea]: { Standard: 1 } });
    assert.deepEqual(Object.keys(r4.body.data), [kurta, tea]);
    assert.deepEqual(Object.keys(r4.body.data[kurta]), ['M', 'S']);

    const got = await api.post('/api/v1/cart/get', {}, { token: u.token });
    assert.equal(got.status, 200);
    assert.equal(got.body.message, 'Cart Data Fetched Successfully');
    assert.deepEqual(got.body.data, r4.body.data);

    const rows = await linesOf(u.row._id);
    assert.deepEqual(rows.map((r) => [r.productId, r.label, r.quantity]), [[kurta, 'M', 2], [tea, 'Standard', 1], [kurta, 'S', 1]]);
});

test('add: unknown product 404, invalid option 400, out of stock and over stock 400', opts, async () => {
    const u = await createTestUser();
    const unknown = await api.post('/api/v1/cart/add', { itemId: newId(), size: 'M' }, { token: u.token });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.message, 'Product not found');

    const kurta = await sized(10, { S: 0, M: 1 });
    const badOption = await api.post('/api/v1/cart/add', { itemId: kurta, size: 'XXL' }, { token: u.token });
    assert.equal(badOption.status, 400);
    const dotted = await api.post('/api/v1/cart/add', { itemId: kurta, size: 'M.x' }, { token: u.token });
    assert.equal(dotted.status, 400);
    assert.equal(dotted.body.message, 'Invalid product option');

    const none = await api.post('/api/v1/cart/add', { itemId: kurta, size: 'S' }, { token: u.token });
    assert.equal(none.status, 400);
    assert.equal(none.body.message, 'This piece is currently out of stock');

    assert.equal((await api.post('/api/v1/cart/add', { itemId: kurta, size: 'M' }, { token: u.token })).status, 200);
    const over = await api.post('/api/v1/cart/add', { itemId: kurta, size: 'M' }, { token: u.token });
    assert.equal(over.status, 400);
    assert.equal(over.body.message, 'Only 1 available — you already have 1 in your bag');

    // Variant products: the variant's own stock
    const ghee = await createProduct({ name: 'Ghee', attributes: [{ name: 'Weight', values: ['500g', '1kg'] }], variants: [variant('500g', 0), variant('1kg', 2)] });
    assert.equal((await api.post('/api/v1/cart/add', { itemId: ghee, size: '500g' }, { token: u.token })).status, 400);
    assert.equal((await api.post('/api/v1/cart/add', { itemId: ghee, size: '1kg' }, { token: u.token })).status, 200);

    const missing = await api.post('/api/v1/cart/add', { itemId: kurta }, { token: u.token });
    assert.equal(missing.status, 400);
});

test('add: parallel clicks never put more than the stock in the cart', opts, async () => {
    const u = await createTestUser();
    const kurta = await sized(3);
    const results = await Promise.all(Array.from({ length: 8 }, () => api.post('/api/v1/cart/add', { itemId: kurta, size: 'L' }, { token: u.token })));
    assert.equal(results.filter((r) => r.status === 200).length, 3);
    for (const r of results.filter((x) => x.status !== 200)) assert.equal(r.status, 400);
    const rows = await linesOf(u.row._id);
    assert.deepEqual(rows.map((r) => r.quantity), [3]);
});

test('update: sets the quantity (keeping the line in place), 0 removes it; stock and option checks', opts, async () => {
    const u = await createTestUser();
    const kurta = await sized(5);
    const tea = await createProduct({ name: 'Tea' });
    await api.post('/api/v1/cart/add', { itemId: kurta, size: 'M' }, { token: u.token });
    await api.post('/api/v1/cart/add', { itemId: tea, size: 'Standard' }, { token: u.token });

    const set = await api.post('/api/v1/cart/update', { itemId: kurta, size: 'M', quantity: 4 }, { token: u.token });
    assert.equal(set.status, 200);
    assert.equal(set.body.message, 'Cart Updated');
    assert.deepEqual(set.body.data, { [kurta]: { M: 4 }, [tea]: { Standard: 1 } });
    assert.deepEqual(Object.keys(set.body.data), [kurta, tea]);

    // A new line through update
    const newLine = await api.post('/api/v1/cart/update', { itemId: kurta, size: 'S', quantity: '2' }, { token: u.token });
    assert.deepEqual(newLine.body.data, { [kurta]: { M: 4, S: 2 }, [tea]: { Standard: 1 } });

    const over = await api.post('/api/v1/cart/update', { itemId: kurta, size: 'M', quantity: 6 }, { token: u.token });
    assert.equal(over.status, 400);
    assert.equal(over.body.message, 'Cannot request 6 units. Only 5 available in stock.');

    const removed = await api.post('/api/v1/cart/update', { itemId: kurta, size: 'M', quantity: 0 }, { token: u.token });
    assert.deepEqual(removed.body.data, { [kurta]: { S: 2 }, [tea]: { Standard: 1 } });
    // The last label of a product: the product disappears from cartData
    const gone = await api.post('/api/v1/cart/update', { itemId: kurta, size: 'S', quantity: 0 }, { token: u.token });
    assert.deepEqual(gone.body.data, { [tea]: { Standard: 1 } });
    // Removing a line of a deleted product needs no product
    const ghost = await api.post('/api/v1/cart/update', { itemId: newId(), size: 'M', quantity: 0 }, { token: u.token });
    assert.equal(ghost.status, 200);

    const unknown = await api.post('/api/v1/cart/update', { itemId: newId(), size: 'M', quantity: 1 }, { token: u.token });
    assert.equal(unknown.status, 404);
    const dollar = await api.post('/api/v1/cart/update', { itemId: kurta, size: '$where', quantity: 1 }, { token: u.token });
    assert.equal(dollar.status, 400);
    assert.equal(dollar.body.message, 'Invalid cart item');
    const bad = await api.post('/api/v1/cart/update', { itemId: kurta, size: 'M', quantity: -1 }, { token: u.token });
    assert.equal(bad.status, 400);
});

test('cart: admins 403, no token 401, a cart is private', opts, async () => {
    const admin = await createTestAdmin();
    const res = await api.post('/api/v1/cart/get', {}, { token: admin.token });
    assert.equal(res.status, 403);
    assert.equal(res.body.message, 'Admins do not participate in consumer shopping carts');
    assert.equal((await api.post('/api/v1/cart/get', {})).status, 401);

    const a = await createTestUser();
    const b = await createTestUser();
    const kurta = await sized(5);
    await api.post('/api/v1/cart/add', { itemId: kurta, size: 'M' }, { token: a.token });
    const other = await api.post('/api/v1/cart/get', {}, { token: b.token });
    assert.deepEqual(other.body.data, {});
});
