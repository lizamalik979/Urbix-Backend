/**
 * Checkout and the order routes on MySQL: stock reservation (including parallel checkouts for the last
 * units), idempotency, order lists, admin status changes, deletion, dashboard.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq, inArray } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { address, checkoutBody, fakeRazorpay, installFakeRazorpay, insertProduct, productRow, variantProduct } from './ordersFixtures.js';
import { createTestAdmin, createTestUser, useTestApp, type TestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { cartItems, orderItems, orders, payments } from '../../src/db/schema/commerce.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

let shopper: TestUser;
let admin: TestUser;

beforeEach(async () => {
    if (testDb.skip) return;
    installFakeRazorpay().reset();
    shopper ??= await createTestUser();
    admin ??= await createTestAdmin();
});

const checkout = (user: TestUser, body: unknown, headers: Record<string, string> = {}) =>
    api.post('/api/v1/order/checkout', body, { token: user.token, headers });

const orderRows = (userId: string) => db.select().from(orders).where(eq(orders.userId, userId));

// ---------- Checkout ----------

test('checkout: creates the order, its lines and payment record, takes the stock and returns what Razorpay Checkout needs', opts, async () => {
    const p = await insertProduct({ price: 200, stock: 5 });
    const user = await createTestUser();
    const res = await checkout(user, checkoutBody([{ productId: p._id, quantity: 2 }], { notes: 'Ring the bell' }));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.match(res.body.message, /Checkout created/);
    const data = res.body.data;
    assert.match(data.id, /^order_/);
    // 2 × ₹200 = ₹400, under the free-delivery threshold (₹499): + ₹10 delivery
    assert.equal(data.amount, 41000);
    assert.equal(data.currency, 'INR');
    assert.equal(data.key, 'rzp_test_fake_key');
    assert.equal(fakeRazorpay.orders.get(data.id)?.amount, 41000);
    assert.equal(data.paymentDeadline, data.order.reservationExpiresAt);

    const order = data.order;
    assert.deepEqual(Object.keys(order).sort(), [
        '_id', 'createdAt', 'discountAmount', 'fulfillmentStatus', 'grandTotal', 'items', 'notes', 'paymentStatus',
        'razorpayOrderId', 'reservationExpiresAt', 'shippingAddress', 'shippingCost', 'subTotal', 'taxAmount'
    ]);
    assert.equal(order.razorpayOrderId, data.id);
    assert.equal(order.subTotal, 400);
    assert.equal(order.shippingCost, 10);
    assert.equal(order.grandTotal, 410);
    assert.equal(order.fulfillmentStatus, 'Pending');
    assert.equal(order.paymentStatus, 'Unpaid');
    assert.equal(order.notes, 'Ring the bell');
    assert.deepEqual(order.shippingAddress, { ...address, email: 'asha@example.test' });
    assert.deepEqual(order.items, [{
        productId: p._id, variantId: 'Standard', size: 'Standard', name: p.name, image: p.image, quantity: 2, priceAtTimeOfPurchase: 200
    }]);
    assert.deepEqual(Object.keys(data.payment).sort(), [
        '_id', 'amount', 'amountRefunded', 'createdAt', 'currency', 'failedAttempts', 'orderId', 'paymentMethod',
        'razorpayOrderId', 'razorpayPaymentId', 'status', 'succeededOnAttempt', 'updatedAt'
    ]);
    assert.equal(data.payment.status, 'Initiated');
    assert.equal(data.payment.orderId, order._id);

    // In the database
    const [row] = await db.select().from(orders).where(eq(orders._id, order._id));
    assert.equal(row.userId, user.row._id);
    assert.equal(row.shipEmail, 'asha@example.test');
    assert.equal(row.idempotencyKey, null);
    assert.equal(row.stockReleased, false);
    assert.ok(row.reservationExpiresAt && row.reservationExpiresAt.getTime() > Date.now() + 25 * 60 * 1000);
    const lines = await db.select().from(orderItems).where(eq(orderItems.orderId, order._id));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].position, 0);
    const [pay] = await db.select().from(payments).where(eq(payments.orderId, order._id));
    assert.equal(pay.amountPaise, 41000);
    assert.equal(pay.amount, 410);
    assert.equal(pay.razorpayOrderId, data.id);
    assert.equal((await productRow(p._id)).stock, 3);
});

test('checkout: free delivery from the threshold; variant prices come from the catalogue', opts, async () => {
    const p = await variantProduct({ M: 4, L: 4 });
    const user = await createTestUser();
    const res = await checkout(user, checkoutBody([{ productId: p._id, size: 'M', quantity: 4 }]));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.order.subTotal, 600);
    assert.equal(res.body.data.order.shippingCost, 0);
    assert.equal(res.body.data.amount, 60000);
});

test('checkout: needs a shopper login', opts, async () => {
    const p = await insertProduct();
    assert.equal((await api.post('/api/v1/order/checkout', checkoutBody([{ productId: p._id }]))).status, 401);
    const res = await checkout(admin, checkoutBody([{ productId: p._id }]));
    assert.equal(res.status, 403);
    assert.equal(res.body.message, 'Admins do not place consumer orders');
});

test('checkout: validation errors are 400s and write nothing', opts, async () => {
    const p = await insertProduct({ stock: 5 });
    const user = await createTestUser();
    let res = await checkout(user, { items: [], shippingAddress: address });
    assert.equal(res.status, 400);
    res = await checkout(user, { items: [{ productId: p._id, size: 'Standard' }] });
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'Valid shippingAddress is required');
    res = await checkout(user, checkoutBody([{ productId: p._id }], { shippingAddress: { firstName: 'A' } }));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'Shipping address is missing: phone, street, city, state, zipcode');
    res = await checkout(user, checkoutBody([{ productId: p._id }], { paymentProvider: 'COD' }));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'Only online payment through Razorpay is available');
    res = await checkout(user, checkoutBody([{ productId: p._id, size: 'XL' }]));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'Invalid product option');
    res = await checkout(user, checkoutBody([{ productId: 'not-an-id' }]));
    assert.equal(res.status, 400);
    assert.equal((await orderRows(user.row._id)).length, 0);
    assert.equal((await productRow(p._id)).stock, 5);
});

test('checkout: a product that no longer exists is a 404', opts, async () => {
    const user = await createTestUser();
    const res = await checkout(user, { items: [{ productId: newId(), size: 'Standard', name: 'Ghost tee' }], shippingAddress: address });
    assert.equal(res.status, 404);
    assert.equal(res.body.message, "Product 'Ghost tee' is no longer available");
});

test('checkout: Razorpay not configured is a 503; Razorpay failing is a 502; nothing is written', opts, async () => {
    const p = await insertProduct({ stock: 5 });
    const user = await createTestUser();
    const keyId = process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_ID;
    try {
        const res = await checkout(user, checkoutBody([{ productId: p._id }]));
        assert.equal(res.status, 503);
        assert.equal(res.body.message, 'Online payments are not available right now. Please try again later.');
    } finally {
        process.env.RAZORPAY_KEY_ID = keyId;
    }
    fakeRazorpay.failOrderCreate = true;
    const res = await checkout(user, checkoutBody([{ productId: p._id }]));
    assert.equal(res.status, 502);
    assert.equal(res.body.message, "Couldn't start the payment with Razorpay. Please try again.");
    assert.equal((await orderRows(user.row._id)).length, 0);
    assert.equal((await productRow(p._id)).stock, 5);
});

test('checkout: out of stock is a 400 with the old message; a multi-product order is all or nothing', opts, async () => {
    const a = await insertProduct({ stock: 5 });
    const b = await insertProduct({ stock: 1, name: 'Rare Tea' });
    const user = await createTestUser();
    let res = await checkout(user, checkoutBody([{ productId: a._id, quantity: 2 }, { productId: b._id, quantity: 2 }]));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, "Insufficient stock for 'Rare Tea'. Available: 1, Requested: 2");
    assert.equal((await productRow(a._id)).stock, 5);
    assert.equal((await productRow(b._id)).stock, 1);
    assert.equal((await orderRows(user.row._id)).length, 0);
    assert.equal((await db.select().from(payments).where(eq(payments.userId, user.row._id))).length, 0);

    // The same product on two lines is summed
    res = await checkout(user, checkoutBody([{ productId: b._id }, { productId: b._id }]));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, "Insufficient stock for 'Rare Tea'. Available: 1, Requested: 2");

    const v = await variantProduct({ M: 1, L: 3 }, { name: 'Hoodie' });
    res = await checkout(user, checkoutBody([{ productId: v._id, size: 'M', quantity: 2 }]));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, "Insufficient stock for 'Hoodie' (M). Available: 1, Requested: 2");

    const legacy = await insertProduct({ name: 'Old Tee', sizes: ['S', 'M'], sizeStock: { S: 1, M: 4 }, stock: 5 });
    res = await checkout(user, checkoutBody([{ productId: legacy._id, size: 'S', quantity: 2 }]));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, "Insufficient stock for 'Old Tee' (Size S). Available: 1, Requested: 2");
});

test('checkout: variant and per-size stock are taken with the product stock', opts, async () => {
    const v = await variantProduct({ M: 3, L: 3 });
    const legacy = await insertProduct({ sizes: ['S', 'M'], sizeStock: { S: 2, M: 4 }, stock: 6 });
    const user = await createTestUser();
    const res = await checkout(user, checkoutBody([
        { productId: v._id, size: 'M', quantity: 2 },
        { productId: legacy._id, size: 'S', quantity: 1 },
    ]));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const vRow = await productRow(v._id);
    assert.equal(vRow.stock, 4);
    assert.deepEqual(vRow.variants.map((x) => [x.label, x.stock]), [['M', 1], ['L', 3]]);
    // The rest of the variant is untouched
    assert.equal(vRow.variants[0].sku, v.variants[0].sku);
    const lRow = await productRow(legacy._id);
    assert.equal(lRow.stock, 5);
    assert.deepEqual(lRow.sizeStock, { S: 1, M: 4 });
});

test('checkout: parallel checkouts for the last units sell exactly the stock, never more', opts, async () => {
    const p = await insertProduct({ stock: 3, name: 'Last Mango Box' });
    const buyers = await Promise.all(Array.from({ length: 8 }, () => createTestUser()));
    const results = await Promise.all(buyers.map((u) => checkout(u, checkoutBody([{ productId: p._id }]))));
    const ok = results.filter((r) => r.status === 201);
    const refused = results.filter((r) => r.status !== 201);
    assert.equal(ok.length, 3, JSON.stringify(results.map((r) => [r.status, r.body.message])));
    for (const r of refused) {
        assert.equal(r.status, 400);
        assert.equal(r.body.message, "Insufficient stock for 'Last Mango Box'. Available: 0, Requested: 1");
    }
    assert.equal((await productRow(p._id)).stock, 0);
    const sold = await db.select().from(orderItems).where(eq(orderItems.productId, p._id));
    assert.equal(sold.length, 3);
    const created = await db.select().from(orders).where(inArray(orders.userId, buyers.map((b) => b.row._id)));
    assert.equal(created.length, 3);
});

test('checkout: parallel checkouts for the last units of a variant', opts, async () => {
    const p = await variantProduct({ M: 2, L: 10 }, { name: 'Variant Tee' });
    const buyers = await Promise.all(Array.from({ length: 6 }, () => createTestUser()));
    const results = await Promise.all(buyers.map((u) => checkout(u, checkoutBody([{ productId: p._id, size: 'M' }]))));
    assert.equal(results.filter((r) => r.status === 201).length, 2);
    for (const r of results.filter((x) => x.status !== 201)) {
        assert.equal(r.body.message, "Insufficient stock for 'Variant Tee' (M). Available: 0, Requested: 1");
    }
    const row = await productRow(p._id);
    assert.equal(row.stock, 10);
    assert.deepEqual(row.variants.map((x) => [x.label, x.stock]), [['M', 0], ['L', 10]]);
});

test('checkout: orders locking the same products in opposite line order both go through (no deadlock)', opts, async () => {
    const a = await insertProduct({ stock: 50 });
    const b = await insertProduct({ stock: 50 });
    const buyers = await Promise.all(Array.from({ length: 6 }, () => createTestUser()));
    const results = await Promise.all(buyers.map((u, i) => checkout(u, checkoutBody(
        i % 2 ? [{ productId: a._id }, { productId: b._id }] : [{ productId: b._id }, { productId: a._id }]
    ))));
    assert.deepEqual(results.map((r) => r.status), [201, 201, 201, 201, 201, 201]);
    assert.equal((await productRow(a._id)).stock, 44);
    assert.equal((await productRow(b._id)).stock, 44);
});

test('checkout: the same idempotency key returns the first checkout, also when sent in parallel', opts, async () => {
    const p = await insertProduct({ stock: 10 });
    const user = await createTestUser();
    const body = checkoutBody([{ productId: p._id }]);
    const first = await checkout(user, body, { 'idempotency-key': 'abc-1' });
    assert.equal(first.status, 201);
    const again = await checkout(user, body, { 'idempotency-key': 'abc-1' });
    assert.equal(again.status, 200);
    assert.equal(again.body.message, 'Order and Payment retrieved (idempotent request)');
    assert.equal(again.body.data.order._id, first.body.data.order._id);
    assert.equal(again.body.data.id, first.body.data.id);
    assert.ok(!('idempotencyKey' in again.body.data.order));
    const [row] = await db.select().from(orders).where(eq(orders._id, first.body.data.order._id));
    assert.equal(row.idempotencyKey, `${user.row._id}:abc-1`);

    // Another shopper may use the same key
    const other = await createTestUser();
    assert.equal((await checkout(other, body, { 'idempotency-key': 'abc-1' })).status, 201);

    const parallel = await Promise.all(Array.from({ length: 4 }, () => checkout(user, { ...body, idempotencyKey: 'abc-2' })));
    const statuses = parallel.map((r) => r.status).sort();
    assert.equal(statuses.filter((s) => s === 201).length, 1, JSON.stringify(parallel.map((r) => [r.status, r.body.message])));
    assert.ok(statuses.every((s) => s === 201 || s === 200));
    assert.equal(new Set(parallel.map((r) => r.body.data.order._id)).size, 1);
    assert.equal((await orderRows(user.row._id)).length, 2);
    // Stock was taken once per order: the losing duplicates rolled back
    assert.equal((await productRow(p._id)).stock, 7);
});

test('checkout: a cancelled checkout is not replayed', opts, async () => {
    const p = await insertProduct({ stock: 10 });
    const user = await createTestUser();
    const first = await checkout(user, checkoutBody([{ productId: p._id }]), { 'idempotency-key': 'k-cancel' });
    await db.update(orders).set({ fulfillmentStatus: 'Cancelled' }).where(eq(orders._id, first.body.data.order._id));
    const res = await checkout(user, checkoutBody([{ productId: p._id }]), { 'idempotency-key': 'k-cancel' });
    assert.equal(res.status, 409);
    assert.equal(res.body.message, 'This checkout was cancelled; please place the order again');
});

test('the root /checkout and /order/razorpay aliases place orders too', opts, async () => {
    const p = await insertProduct({ stock: 10 });
    const user = await createTestUser();
    assert.equal((await api.post('/checkout', checkoutBody([{ productId: p._id }]), { token: user.token })).status, 201);
    assert.equal((await api.post('/api/v1/order/razorpay', checkoutBody([{ productId: p._id }]), { token: user.token })).status, 201);
    assert.equal((await api.post('/api/v1/payment/checkout', checkoutBody([{ productId: p._id }]), { token: user.token })).status, 201);
    assert.equal((await productRow(p._id)).stock, 7);
});

test('GET /order/delivery is public', opts, async () => {
    const res = await api.get('/api/v1/order/delivery');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, { deliveryCharge: 10, freeDeliveryThreshold: 499 });
});

// ---------- Lists ----------

const placeOrders = async (user: TestUser, n: number, productId: string) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
        const res = await checkout(user, checkoutBody([{ productId }]));
        assert.equal(res.status, 201);
        ids.push(res.body.data.order._id);
    }
    return ids;
};

test('userorders: newest first, paged, with payments and products, only the shopper\'s own', opts, async () => {
    const p = await insertProduct({ stock: 50 });
    const user = await createTestUser();
    const other = await createTestUser();
    const ids = await placeOrders(user, 3, p._id);
    await placeOrders(other, 1, p._id);

    const res = await api.get('/api/v1/order/userorders?limit=2', { token: user.token });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'User Orders Fetched successfully');
    assert.deepEqual(res.body.pagination, { total: 3, page: 1, limit: 2, totalPages: 2, hasNextPage: true });
    assert.deepEqual(res.body.data.map((o: { _id: string }) => o._id), [ids[2], ids[1]]);
    const o = res.body.data[0];
    assert.equal(o.id, o._id);
    assert.equal(o.userId, user.row._id);
    assert.equal(o.amount, o.grandTotal);
    assert.equal(o.status, 'Pending');
    assert.equal(o.payment, false);
    assert.deepEqual(o.address, o.shippingAddress);
    assert.equal(typeof o.date, 'number');
    assert.equal(o.paymentProvider, 'Razorpay');
    assert.equal(o.paymentMethod, 'Razorpay');
    assert.ok(!('idempotencyKey' in o));
    assert.equal(o.payments.length, 1);
    assert.equal(o.payments[0].orderId, o._id);
    assert.deepEqual(o.payments[0].attempts, []);
    assert.ok(!('attemptsVersion' in o.payments[0]));
    assert.deepEqual(o.items[0].productId, { _id: p._id, category: p.category, name: p.name, price: p.price, image: p.image });
    assert.match(o.items[0]._id, /^[0-9a-f]{24}$/);

    const page2 = await api.post('/api/v1/order/userorders', { page: 2, limit: 2 }, { token: user.token });
    assert.deepEqual(page2.body.data.map((x: { _id: string }) => x._id), [ids[0]]);

    // Someone else's orders: 403 for a shopper; an admin may look
    const forbidden = await api.get(`/api/v1/order/userorders?userId=${other.row._id}`, { token: user.token });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.message, 'Access denied: You can only view your own purchases');
    const asAdmin = await api.get(`/api/v1/order/userorders?userId=${user.row._id}`, { token: admin.token });
    assert.equal(asAdmin.status, 200);
    assert.equal(asAdmin.body.pagination.total, 3);
    const bad = await api.get('/api/v1/order/userorders?userId=nope', { token: admin.token });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.message, 'Invalid user ID');
    assert.equal((await api.get('/api/v1/order/userorders')).status, 401);
});

test('order list (admin): filters, search, paging; products show their stock; deleted products are null', opts, async () => {
    const p = await insertProduct({ stock: 50 });
    const gone = await insertProduct({ stock: 50 });
    const user = await createTestUser({ email: 'lister@example.test' });
    const [first, second] = await placeOrders(user, 2, p._id);
    const goneOrder = (await checkout(user, checkoutBody([{ productId: gone._id }]))).body.data.order._id;
    await db.update(orders).set({ paymentStatus: 'Paid', fulfillmentStatus: 'Shipped' }).where(eq(orders._id, second));
    await db.update(orders).set({ orderNumber: 'ORD-20240101-ABCD' }).where(eq(orders._id, first));
    const { products } = await import('../../src/db/schema/products.js');
    await db.delete(products).where(eq(products._id, gone._id));

    const list = (query: string) => api.get(`/api/v1/order/list?${query}`, { token: admin.adminToken });

    assert.equal((await api.get('/api/v1/order/list', { token: user.adminToken })).status, 403);
    let res = await list('limit=100');
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'All Orders Fetched Successfully');
    const shipped = res.body.data.find((o: { _id: string }) => o._id === second);
    assert.equal(shipped.payment, true);
    assert.equal(shipped.items[0].productId.stock, 48);
    assert.equal(res.body.data.find((o: { _id: string }) => o._id === goneOrder).items[0].productId, null);

    res = await list('status=Shipped');
    assert.deepEqual(res.body.data.map((o: { _id: string }) => o._id), [second]);
    res = await list('paymentStatus=Paid');
    assert.ok(res.body.data.every((o: { paymentStatus: string }) => o.paymentStatus === 'Paid'));
    res = await list(`search=${second.toUpperCase()}`);
    assert.deepEqual(res.body.data.map((o: { _id: string }) => o._id), [second]);
    const razorpayOrderId = res.body.data[0].razorpayOrderId;
    res = await list(`search=${razorpayOrderId}`);
    assert.deepEqual(res.body.data.map((o: { _id: string }) => o._id), [second]);
    res = await list('search=ord-2024');
    assert.deepEqual(res.body.data.map((o: { _id: string }) => o._id), [first]);
    assert.equal(res.body.data[0].orderNumber, 'ORD-20240101-ABCD');
    res = await list('search=ord_2024');
    assert.deepEqual(res.body.data, []);
    res = await list('search=ASHA@example.test&limit=1');
    assert.equal(res.body.data.length, 1);
    assert.ok(res.body.pagination.total >= 3);
    res = await list(`from=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`);
    assert.deepEqual(res.body.data, []);
});

// ---------- Status changes ----------

const newOrder = async (user: TestUser, productId: string, qty = 1) => {
    const res = await checkout(user, checkoutBody([{ productId, quantity: qty }]));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.data.order._id as string;
};

const setStatus = (body: Record<string, unknown>) => api.post('/api/v1/order/status', body, { token: admin.adminToken });

test('status: an unpaid order can only be cancelled (with a reason); cancelling gives the stock back once', opts, async () => {
    const p = await insertProduct({ stock: 5 });
    const user = await createTestUser();
    const orderId = await newOrder(user, p._id, 2);
    assert.equal((await productRow(p._id)).stock, 3);

    let res = await setStatus({ orderId, status: 'Placed' });
    assert.equal(res.status, 409);
    assert.equal(res.body.message, "This online order hasn't been paid yet");
    res = await setStatus({ orderId, status: 'Processing' });
    assert.equal(res.status, 409);
    assert.equal(res.body.message, 'Cannot change an order from Pending to Processing');
    res = await setStatus({ orderId, status: 'Cancelled' });
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'Please give a reason for cancelling this order');
    res = await setStatus({ orderId, status: 'Pending' });
    assert.equal(res.status, 400);
    res = await setStatus({ orderId: 'xyz', status: 'Placed' });
    assert.equal(res.status, 400);
    res = await setStatus({ orderId: newId(), status: 'Placed' });
    assert.equal(res.status, 404);
    assert.equal(res.body.message, 'Order not found');

    res = await setStatus({ orderId, status: 'Cancelled', reason: 'Customer asked' });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Status Updated Successfully');
    assert.equal(res.body.data.fulfillmentStatus, 'Cancelled');
    assert.equal(res.body.data.cancelledBy, 'admin');
    assert.equal(res.body.data.cancellationReason, 'Customer asked');
    assert.equal(res.body.data.reservationExpiresAt, null);
    assert.equal((await productRow(p._id)).stock, 5);
    const [row] = await db.select().from(orders).where(eq(orders._id, orderId));
    assert.equal(row.stockReleased, true);
    const [pay] = await db.select().from(payments).where(eq(payments.orderId, orderId));
    assert.equal(pay.status, 'Failed');
    assert.equal(pay.errorMessage, 'Customer asked');

    res = await setStatus({ orderId, status: 'Cancelled', reason: 'again' });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Status unchanged');
    res = await setStatus({ orderId, status: 'Placed' });
    assert.equal(res.status, 409);
    assert.equal(res.body.message, 'Cannot change an order from Cancelled to Placed');
    assert.equal((await productRow(p._id)).stock, 5);
});

test('status: parallel cancels of the same order restock it once', opts, async () => {
    const p = await insertProduct({ stock: 5 });
    const user = await createTestUser();
    const orderId = await newOrder(user, p._id, 3);
    const results = await Promise.all(Array.from({ length: 5 }, () => setStatus({ orderId, status: 'Cancelled', reason: 'dup' })));
    assert.ok(results.every((r) => r.status === 200 || r.status === 409), JSON.stringify(results.map((r) => r.body.message)));
    assert.equal((await productRow(p._id)).stock, 5);
});

test('status: a paid order moves through its stages; Delivered is final; it can\'t be cancelled here', opts, async () => {
    const p = await insertProduct({ stock: 5 });
    const user = await createTestUser();
    const orderId = await newOrder(user, p._id);
    await db.update(orders).set({ paymentStatus: 'Paid', fulfillmentStatus: 'Placed', reservationExpiresAt: null }).where(eq(orders._id, orderId));

    let res = await setStatus({ orderId, status: 'Cancelled', reason: 'no' });
    assert.equal(res.status, 409);
    assert.match(res.body.message, /has been paid/);
    res = await setStatus({ orderId, status: 'Shipped' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'Shipped');
    assert.ok(!('payments' in res.body.data));
    res = await setStatus({ orderId, status: 'Delivered' });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.deliveredAt);
    res = await setStatus({ orderId, status: 'Placed' });
    assert.equal(res.status, 409);
    assert.equal(res.body.message, 'Cannot change an order from Delivered to Placed');
});

test('status: an older cash-on-delivery order is marked paid on delivery', opts, async () => {
    const p = await insertProduct({ stock: 5 });
    const user = await createTestUser();
    const orderId = await newOrder(user, p._id);
    await db.update(orders).set({ fulfillmentStatus: 'Shipped' }).where(eq(orders._id, orderId));
    await db.update(payments).set({ paymentProvider: 'COD' }).where(eq(payments.orderId, orderId));
    const res = await setStatus({ orderId, status: 'Delivered' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.paymentStatus, 'Paid');
    const [pay] = await db.select().from(payments).where(eq(payments.orderId, orderId));
    assert.equal(pay.status, 'Success');
});

// ---------- Deletion ----------

test('delete: only unpaid orders whose payment window closed; stock goes back; order, lines and payments go', opts, async () => {
    const p = await insertProduct({ stock: 5 });
    const user = await createTestUser();
    const orderId = await newOrder(user, p._id, 2);
    const del = (body: unknown, token = admin.adminToken) => api.post('/api/v1/order/delete', body, { token });

    assert.equal((await del({ orderId }, user.adminToken)).status, 403);
    let res = await del({ orderId });
    assert.equal(res.status, 409);
    assert.match(res.body.message, /payment may still arrive/);
    assert.equal((await del({ orderId: newId() })).status, 404);
    assert.equal((await del({ orderId: 'bad' })).status, 400);

    await db.update(orders).set({ reservationExpiresAt: new Date(Date.now() - 1000) }).where(eq(orders._id, orderId));
    // Razorpay can't be asked: refused
    fakeRazorpay.failFetch = true;
    res = await del({ orderId });
    assert.equal(res.status, 503);
    fakeRazorpay.failFetch = false;

    res = await del({ orderId });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Order and linked payments deleted successfully');
    assert.equal((await db.select().from(orders).where(eq(orders._id, orderId))).length, 0);
    assert.equal((await db.select().from(orderItems).where(eq(orderItems.orderId, orderId))).length, 0);
    assert.equal((await db.select().from(payments).where(eq(payments.orderId, orderId))).length, 0);
    assert.equal((await productRow(p._id)).stock, 5);
});

test('delete: paid at Razorpay (not yet recorded) keeps the order and records the payment', opts, async () => {
    const p = await insertProduct({ stock: 5 });
    const user = await createTestUser();
    const res0 = await checkout(user, checkoutBody([{ productId: p._id }]));
    const orderId = res0.body.data.order._id;
    await db.update(orders).set({ reservationExpiresAt: new Date(Date.now() - 1000) }).where(eq(orders._id, orderId));
    fakeRazorpay.pay(res0.body.data.id);
    const res = await api.post('/api/v1/order/delete', { orderId }, { token: admin.adminToken });
    assert.equal(res.status, 409);
    assert.equal(res.body.message, 'Razorpay has a payment for this order, so it has been recorded and the order is kept.');
    const [row] = await db.select().from(orders).where(eq(orders._id, orderId));
    assert.equal(row.paymentStatus, 'Paid');
    const again = await api.post('/api/v1/order/delete', { orderId }, { token: admin.adminToken });
    assert.equal(again.status, 409);
    assert.equal(again.body.message, "Paid orders can't be deleted.");
});

// ---------- Dashboard and cron ----------

test('dashboard: counts, collected revenue and monthly sales from SQL', opts, async () => {
    await testDb.truncate('payment_attempts', 'payments', 'order_items', 'orders');
    const p = await insertProduct({ stock: 50, price: 100 });
    const user = await createTestUser();
    const [paid, delivered, pending] = await placeOrders(user, 3, p._id);
    await db.update(orders).set({ paymentStatus: 'Paid', fulfillmentStatus: 'Placed' }).where(eq(orders._id, paid));
    await db.update(orders).set({ fulfillmentStatus: 'Delivered' }).where(eq(orders._id, delivered));
    void pending;

    const res = await api.get('/api/v1/order/dashboard', { token: admin.adminToken });
    assert.equal(res.status, 200);
    const s = res.body.data;
    assert.equal(s.totalOrders, 3);
    assert.equal(s.deliveredOrders, 1);
    assert.equal(s.pendingOrders, 1);
    assert.equal(s.totalRevenue, 220);
    assert.ok(s.totalProducts >= 1);
    assert.ok(s.totalUsers >= 1);
    assert.deepEqual(s.paymentDistribution, { razorpay: 3, cod: 0, stripe: 0 });
    assert.equal(s.recentOrders.length, 3);
    assert.equal(s.recentOrders[0]._id, pending);
    assert.equal(s.recentOrders[0].payments.length, 1);
    const month = new Date().toISOString().slice(0, 7);
    assert.deepEqual(s.monthlySales, [{ _id: month, revenue: 220, orders: 2 }]);
});

test('maintenance cron needs CRON_SECRET', opts, async () => {
    process.env.CRON_SECRET = 'cron-secret-for-tests';
    let res = await api.get('/api/v1/order/maintenance/release-expired', { headers: { authorization: 'Bearer wrong' } });
    assert.equal(res.status, 401);
    assert.equal(res.body.message, 'Invalid cron credentials');
    res = await api.get('/api/v1/order/maintenance/release-expired', { headers: { authorization: 'Bearer cron-secret-for-tests' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Payment maintenance run');
    assert.ok('reconcile' in res.body.data && 'releaseExpired' in res.body.data);
});

test('cart lines of the order stay until it is paid', opts, async () => {
    const p = await insertProduct({ stock: 5 });
    const user = await createTestUser();
    await db.insert(cartItems).values({ userId: user.row._id, productId: p._id, label: 'Standard', quantity: 1 });
    await newOrder(user, p._id);
    const cart = await db.select().from(cartItems).where(eq(cartItems.userId, user.row._id)).orderBy(asc(cartItems.seq));
    assert.equal(cart.length, 1);
});
