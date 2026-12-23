/**
 * The product marketing report (GET /api/v1/product/:id/marketing) on MySQL: every figure computed in SQL from
 * orders, order lines, reviews, wishlists and carts, checked against a hand-made data set.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { products } from '../../src/db/schema/products.js';
import { reviews } from '../../src/db/schema/catalog.js';
import { cartItems, orders, orderItems } from '../../src/db/schema/commerce.js';
import { userWishlist } from '../../src/db/schema/users.js';
import { REPORT_TIME_ZONE, localDayKey } from '../../src/utils/marketingReport.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const DAY = 86_400_000;
const now = Date.now();
const daysAgo = (n: number) => new Date(now - n * DAY);

const insertProduct = async (name: string, category: string) => {
    const _id = newId();
    await db.insert(products).values({ _id, name, price: 120, discount: 10, image: [`https://cdn.example/${_id}.jpg`], category, date: now });
    return _id;
};

interface Line { productId: string; quantity: number; price: number; name?: string; category?: string }

const insertOrder = async (
    userId: string,
    createdAt: Date,
    lines: Line[],
    extra: Partial<typeof orders.$inferInsert> = {}
) => {
    const _id = newId();
    const subTotal = lines.reduce((s, l) => s + l.price * l.quantity, 0);
    await db.insert(orders).values({
        _id, userId, subTotal, grandTotal: subTotal - (extra.discountAmount ?? 0), paymentStatus: 'Paid', fulfillmentStatus: 'Placed',
        shipFirstName: 'A', shipPhone: '9999999999', shipStreet: 'S', shipCity: 'Pune', shipState: 'MH', shipZipcode: '411001', shipCountry: 'India',
        createdAt, updatedAt: createdAt, ...extra
    });
    await db.insert(orderItems).values(lines.map((l, position) => ({
        orderId: _id, position, productId: l.productId, quantity: l.quantity, priceAtTimeOfPurchase: l.price,
        name: l.name ?? 'Line', category: l.category ?? 'Tea', image: [`https://cdn.example/line-${l.productId}.jpg`]
    })));
    return _id;
};

test('marketing report: every figure from SQL', opts, async () => {
    const admin = await createTestAdmin();
    const [u1, u2, u3, u4, u5] = await Promise.all(Array.from({ length: 5 }, () => createTestUser()));
    const P = await insertProduct('Masala Chai', 'Tea');
    const Q = await insertProduct('Green Tea', 'Tea');
    const R = await insertProduct('Coffee', 'Coffee');
    await insertProduct('Lowercase Tea', 'tea'); // a different category text: not counted
    const P_line = (quantity: number, price: number): Line => ({ productId: P, quantity, price, name: 'Masala Chai' });

    // u2 bought something else before: a returning customer
    await insertOrder(u2.row._id, daysAgo(100), [{ productId: R, quantity: 1, price: 100, category: 'Coffee' }]);
    // Current period (30 days)
    await insertOrder(u1.row._id, daysAgo(2), [P_line(2, 100), { productId: Q, quantity: 1, price: 50, name: 'Green Tea' }], {
        discountAmount: 25, coupon: ' save10 ', shipState: 'MH', shipCity: 'Pune'
    });
    // 20:00 UTC is 01:30 the next day in India
    const lateEvening = new Date(daysAgo(5));
    lateEvening.setUTCHours(20, 0, 0, 0);
    await insertOrder(u2.row._id, lateEvening, [P_line(1, 120)], { fulfillmentStatus: 'Delivered', paymentStatus: 'Unpaid', shipState: 'KA', shipCity: 'Bengaluru' });
    await insertOrder(u1.row._id, daysAgo(10), [P_line(1, 100)]);
    await insertOrder(u3.row._id, daysAgo(3), [P_line(1, 100)], { paymentStatus: 'Unpaid', fulfillmentStatus: 'Pending' });
    await insertOrder(u3.row._id, daysAgo(4), [P_line(1, 100)], { paymentStatus: 'Unpaid', fulfillmentStatus: 'Cancelled', cancelledBy: 'system' });
    await insertOrder(u2.row._id, daysAgo(6), [P_line(1, 100)], { paymentStatus: 'Refunded', fulfillmentStatus: 'Cancelled', cancelledBy: 'admin' });
    await insertOrder(u4.row._id, daysAgo(1), [{ productId: Q, quantity: 3, price: 50, name: 'Green Tea' }]);
    // Previous period
    await insertOrder(u5.row._id, daysAgo(40), [P_line(1, 100)]);

    await db.insert(userWishlist).values([{ userId: u1.row._id, productId: P }, { userId: u4.row._id, productId: P }]);
    await db.insert(cartItems).values([
        { userId: u3.row._id, productId: P, label: 'M', quantity: 2 },
        { userId: u3.row._id, productId: P, label: 'L', quantity: 1 },
        { userId: u4.row._id, productId: Q, label: 'M', quantity: 5 }
    ]);
    const review = (userId: string, rating: number, createdAt: Date) => ({
        productId: P, userId, userName: 'X', rating, comment: 'ok', createdAt, updatedAt: createdAt
    });
    await db.insert(reviews).values([review(u1.row._id, 5, daysAgo(3)), review(u2.row._id, 2, daysAgo(40)), review(u5.row._id, 4, daysAgo(100))]);

    const res = await api.get(`/api/v1/product/${P}/marketing?range=30d`, { token: admin.adminToken });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.message, 'Product marketing report');
    const r = res.body.data;

    assert.equal(r.range, '30d');
    assert.equal(r.timeZone, REPORT_TIME_ZONE);
    assert.equal(r.period.days, 30);
    assert.equal(r.period.bucket, 'day');
    assert.deepEqual(r.product, {
        _id: P, name: 'Masala Chai', image: `https://cdn.example/${P}.jpg`, category: 'Tea', price: 120, discount: 10,
        effectivePrice: 108, stock: 50, bestseller: false, createdAt: r.product.createdAt
    });

    assert.deepEqual(r.kpis.current, {
        checkouts: 6, paidOrders: 3, unitsSold: 4, revenue: 420, abandoned: 1, awaitingPayment: 1, cancelledAfterPayment: 1,
        refunded: 1, delivered: 1, buyers: 2, couponOrders: 1, discountGiven: 20, avgBasketValue: 148.33, avgUnitsPerOrder: 1.33
    });
    assert.deepEqual(r.kpis.previous, {
        checkouts: 1, paidOrders: 1, unitsSold: 1, revenue: 100, abandoned: 0, awaitingPayment: 0, cancelledAfterPayment: 0,
        refunded: 0, delivered: 0, buyers: 1, couponOrders: 0, discountGiven: 0, avgBasketValue: 100, avgUnitsPerOrder: 1
    });
    assert.deepEqual(r.funnel, { wishlisted: 2, inCarts: 1, cartUnits: 3, checkouts: 6, paid: 3, delivered: 1 });

    assert.equal(r.series.length, 31);
    assert.equal(r.series.reduce((s: number, p: { revenue: number }) => s + p.revenue, 0), 420);
    const lateKey = localDayKey(lateEvening);
    assert.notEqual(lateKey, lateEvening.toISOString().slice(0, 10)); // the next day locally (India)
    assert.deepEqual(r.series.find((p: { key: string }) => p.key === lateKey), { key: lateKey, revenue: 120, units: 1, orders: 1 });

    assert.deepEqual(r.geography.states, [
        { name: 'MH', revenue: 300, units: 3, orders: 2 },
        { name: 'KA', revenue: 120, units: 1, orders: 1 }
    ]);
    assert.deepEqual(r.geography.cities.map((c: { name: string }) => c.name), ['Pune', 'Bengaluru']);
    assert.deepEqual(r.coupons, [{ code: 'SAVE10', orders: 1, revenue: 200, discount: 20 }]);
    assert.deepEqual(r.pricePoints, [
        { price: 100, units: 3, revenue: 300, orders: 2 },
        { price: 120, units: 1, revenue: 120, orders: 1 }
    ]);

    assert.equal(r.timing.weekday.length, 7);
    assert.equal(r.timing.hour.length, 24);
    assert.equal(r.timing.weekday.reduce((s: number, d: { orders: number }) => s + d.orders, 0), 3);
    assert.equal(r.timing.hour.reduce((s: number, h: { units: number }) => s + h.units, 0), 4);
    if (REPORT_TIME_ZONE === 'Asia/Kolkata') assert.equal(r.timing.hour[1].orders >= 1, true);
    // Monday first: the late-evening order's local weekday
    const localWeekday = new Intl.DateTimeFormat('en-US', { timeZone: REPORT_TIME_ZONE, weekday: 'short' }).format(lateEvening);
    const mondayFirst = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(localWeekday);
    assert.ok(r.timing.weekday[mondayFirst].orders >= 1);

    assert.deepEqual(r.crossSell, [{ productId: Q, name: 'Green Tea', image: `https://cdn.example/line-${Q}.jpg`, orders: 1, units: 1 }]);
    assert.deepEqual(r.customers, { buyers: 2, newToStore: 1, returning: 1, buyersAllTime: 3, repeatBuyersAllTime: 1 });
    assert.deepEqual(r.reviews, {
        current: { count: 1, average: 5, positive: 1, negative: 0 },
        previous: { count: 1, average: 2, positive: 0, negative: 1 },
        allTime: { count: 3, average: 3.7 }
    });
    assert.deepEqual(r.category, { name: 'Tea', rank: 1, sellers: 2, products: 2, productRevenue: 420, categoryRevenue: 620, share: 67.7 });
    assert.deepEqual(r.inventory, { stock: 50, dailyVelocity: 0.13, daysOfCover: 384 });

    // All time: starts at the product's first order, no previous period
    const all = await api.get(`/api/v1/product/${P}/marketing?range=all&refresh=1`, { token: admin.adminToken });
    assert.equal(all.status, 200);
    assert.equal(all.body.data.period.previousStart, null);
    assert.equal(all.body.data.kpis.previous, null);
    assert.equal(all.body.data.reviews.previous, null);
    // 40 days and the few milliseconds since, rounded up
    assert.equal(all.body.data.period.days, 41);
    assert.equal(all.body.data.period.start, daysAgo(40).toISOString());
    assert.equal(all.body.data.kpis.current.paidOrders, 4);
    assert.equal(all.body.data.reviews.current.count, 2);

    // A product nobody bought lately (u2 bought it 100 days ago)
    const quiet = await api.get(`/api/v1/product/${R}/marketing?range=7d`, { token: admin.adminToken });
    assert.equal(quiet.status, 200);
    assert.equal(quiet.body.data.kpis.current.checkouts, 0);
    assert.deepEqual(quiet.body.data.customers, { buyers: 0, newToStore: 0, returning: 0, buyersAllTime: 1, repeatBuyersAllTime: 0 });
    assert.equal(quiet.body.data.category.rank, null);
});

test('marketing report: 400 invalid id, 404 missing product, admins only', opts, async () => {
    const admin = await createTestAdmin();
    const bad = await api.get('/api/v1/product/xyz/marketing', { token: admin.adminToken });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.message, 'Invalid Product ID');
    const missing = await api.get(`/api/v1/product/${newId()}/marketing`, { token: admin.adminToken });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.message, 'Product not found');
    const shopper = await createTestUser();
    assert.equal((await api.get(`/api/v1/product/${newId()}/marketing`, { token: shopper.adminToken })).status, 403);
});
