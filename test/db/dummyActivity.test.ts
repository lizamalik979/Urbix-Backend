/**
 * Dummy activity on MySQL (repositories/dummyActivity.ts): the products it orders from, the rows it writes,
 * the product ratings it recalculates, and removing it again without touching real data or stock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { withTransaction } from '../../src/db/tx.js';
import { users, userAddresses, userWishlist } from '../../src/db/schema/users.js';
import { orders, orderItems, payments } from '../../src/db/schema/commerce.js';
import { reviews } from '../../src/db/schema/catalog.js';
import { products } from '../../src/db/schema/products.js';
import { isPasswordCorrect, hashPassword } from '../../src/services/authTokens.js';
import { DUMMY_PASSWORD, generateDummyActivity } from '../../src/utils/dummyActivity.js';
import {
    countDummyActivity, hasDummyUsers, insertDummyActivity, loadSourceProducts, recalculateProductRatings, removeDummyActivity
} from '../../src/repositories/dummyActivity.js';

const testDb = useTestDatabase();
const opts = { skip: testDb.skip };

const variant = (label: string, price: number | null, status = 'active', stock = 30) => ({ label, price, status, stock, sku: label });
type Variants = (typeof products.$inferInsert)['variants'];

const addProduct = async (values: Partial<typeof products.$inferInsert> = {}) => {
    const _id = newId();
    await db.insert(products).values({ _id, name: `Product ${_id.slice(-4)}`, price: 100, image: ['https://img/x.png'], category: 'Snacks', date: Date.now(), stock: 40, ...values });
    return _id;
};
const addUser = async (email: string) => {
    const _id = newId();
    await db.insert(users).values({ _id, name: 'Real Shopper', email });
    return _id;
};
const addOrder = async (userId: string, orderNumber: string | null) => {
    const _id = newId();
    await db.insert(orders).values({
        _id, userId, orderNumber, subTotal: 100, grandTotal: 110, shipFirstName: 'Real', shipPhone: '9999999999',
        shipStreet: '1 Road', shipCity: 'Pune', shipState: 'Maharashtra', shipZipcode: '411001', shipCountry: 'India',
    });
    await db.insert(payments).values({ _id: newId(), orderId: _id, userId, amount: 110 });
    return _id;
};
const addReview = (productId: string, userId: string, rating: number, status: 'approved' | 'pending' | 'rejected' = 'approved') =>
    db.insert(reviews).values({ _id: newId(), productId, userId, userName: 'R', rating, comment: 'ok', status, isApproved: status === 'approved' });
const ratingOf = async (id: string) => {
    const [row] = await db.select({ ratingAverage: products.ratingAverage, ratingCount: products.ratingCount }).from(products).where(eq(products._id, id));
    return row;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const countRows = async (table: any) =>
    Number((await db.select({ n: sql<number>`COUNT(*)` }).from(table))[0].n);

test('ratings are recalculated in SQL from approved reviews, rounded like Math.round(avg * 10) / 10', opts, async () => {
    await testDb.truncate('reviews', 'products');
    const a = await addProduct();
    const b = await addProduct({ ratingAverage: 3, ratingCount: 9 });
    const c = await addProduct();
    for (const r of [4, 4, 4, 5]) await addReview(a, newId(), r); // 4.25 → 4.3 (half rounds up, not to even)
    await addReview(a, newId(), 1, 'pending');
    await addReview(a, newId(), 1, 'rejected');
    // An older review approved only through isApproved still counts, as in the old $or
    await db.insert(reviews).values({ _id: newId(), productId: c, userId: newId(), userName: 'R', rating: 2, comment: 'x', status: 'pending', isApproved: true });

    assert.equal(await recalculateProductRatings(db, [a, b, c, a]), 3);
    assert.deepEqual(await ratingOf(a), { ratingAverage: 4.3, ratingCount: 4 });
    assert.deepEqual(await ratingOf(b), { ratingAverage: 0, ratingCount: 0 }, 'no approved reviews: back to 0');
    assert.deepEqual(await ratingOf(c), { ratingAverage: 2, ratingCount: 1 });
});

test('only buyable products and their active, priced variants are ordered from, in id order', opts, async () => {
    await testDb.truncate('products');
    const plain = await addProduct({ name: 'Plain', price: 50 });
    const mixed = await addProduct({
        name: 'Mixed', price: 80,
        variants: [variant('200 g', 80), variant('500 g', 150, 'hidden'), variant('1 kg', null), variant('', 0)] as unknown as Variants,
    });
    await addProduct({ name: 'Free', price: 0 });
    await addProduct({ name: 'Nothing buyable', price: 90, variants: [variant('Big', 90, 'draft')] as unknown as Variants });

    const source = await loadSourceProducts();
    assert.deepEqual(source.map((p) => p.name), [plain, mixed].sort().map((id) => (id === plain ? 'Plain' : 'Mixed')));
    const m = source.find((p) => p._id === mixed)!;
    assert.deepEqual(m.variants, [{ label: '200 g', price: 80 }]);
    assert.deepEqual(m.image, ['https://img/x.png']);
    assert.deepEqual(source.find((p) => p._id === plain)!.variants, []);
});

test('seeding writes every row as generated, leaves stock alone, rates the products; removing puts it all back', opts, async () => {
    await testDb.truncate('reviews', 'payments', 'order_items', 'orders', 'user_wishlist', 'user_addresses', 'users', 'products');
    const productIds: string[] = [];
    for (let i = 0; i < 40; i++) {
        productIds.push(await addProduct({
            name: `Item ${i}`, price: 60 + i,
            variants: (i % 3 === 0 ? [] : [variant('250 g', 60 + i), variant('1 kg', 200 + i)]) as unknown as Variants,
        }));
    }
    const stockBefore = await db.select({ _id: products._id, stock: products.stock, variants: products.variants }).from(products).orderBy(asc(products._id));

    // Real data that must survive the removal
    const realUser = await addUser('real@example.com');
    const realOrder = await addOrder(realUser, 'ORD-20250101-ABCD');
    const lowercaseOrder = await addOrder(realUser, 'dmy-not-ours');
    await addReview(productIds[0], realUser, 5);
    await recalculateProductRatings(db, [productIds[0]]); // as posting the review did
    // An order with a DMY- number counts as dummy whoever owns it (as before)
    await addOrder(realUser, 'DMY-20250101-99999');

    const activity = generateDummyActivity(await loadSourceProducts(), { users: 25, seed: 5, now: new Date() });
    assert.ok(activity.reviews.length > 0 && activity.orders.length > 0);
    const hash = await hashPassword(DUMMY_PASSWORD);
    const rated = await withTransaction((tx) => insertDummyActivity(tx, activity, hash));
    assert.equal(rated, new Set(activity.reviews.map((r) => r.productId)).size);

    assert.equal(await hasDummyUsers(), true);
    assert.deepEqual(await countDummyActivity(), {
        users: activity.users.length,
        orders: activity.orders.length + 1,
        payments: activity.payments.length + 1,
        reviews: activity.reviews.length,
    });

    // Shoppers, with their addresses and wishlist, can sign in with the dummy password
    const shopper = activity.users.find((u) => u.addresses.length > 1 && u.wishlist.length > 0) ?? activity.users[0];
    const [row] = await db.select().from(users).where(eq(users._id, shopper._id));
    assert.equal(row.email, shopper.email);
    assert.equal(row.mobile, null);
    assert.equal(row.createdAt.toISOString(), shopper.createdAt.toISOString());
    assert.ok(await isPasswordCorrect(DUMMY_PASSWORD, row.password));
    const addresses = await db.select().from(userAddresses).where(eq(userAddresses.userId, shopper._id)).orderBy(asc(userAddresses.position));
    assert.deepEqual(addresses.map((a) => [a._id, a.label, a.isDefault]), shopper.addresses.map((a) => [a._id, a.label, a.isDefault]));
    const wishlist = await db.select().from(userWishlist).where(eq(userWishlist.userId, shopper._id)).orderBy(asc(userWishlist.seq));
    assert.deepEqual(wishlist.map((w) => w.productId), shopper.wishlist);

    // Orders keep their lines in order, their address, and no Razorpay order (payment jobs never see them)
    const order = activity.orders.find((o) => o.items.length > 1) ?? activity.orders[0];
    const [o] = await db.select().from(orders).where(eq(orders._id, order._id));
    assert.equal(o.orderNumber, order.orderNumber);
    assert.equal(o.razorpayOrderId, null);
    assert.equal(o.stockReleased, true);
    assert.equal(o.fulfillmentStatus, order.fulfillmentStatus);
    assert.equal(o.shipCity, order.shippingAddress.city);
    assert.equal(o.grandTotal, order.grandTotal);
    const lines = await db.select().from(orderItems).where(eq(orderItems.orderId, order._id)).orderBy(asc(orderItems.position));
    assert.deepEqual(lines.map((l) => [l._id, l.productId, l.variantId, l.quantity, l.priceAtTimeOfPurchase]),
        order.items.map((i) => [i._id, i.productId, i.variantId, i.quantity, i.priceAtTimeOfPurchase]));
    const [p] = await db.select().from(payments).where(eq(payments.orderId, order._id));
    const generated = activity.payments.find((x) => x.orderId === order._id)!;
    assert.equal(p.status, generated.status);
    assert.equal(p.amountPaise, generated.amountPaise);
    assert.equal(p.refundedPaise, generated.refundedPaise ?? null);

    // Stock untouched
    assert.deepEqual(await db.select({ _id: products._id, stock: products.stock, variants: products.variants }).from(products).orderBy(asc(products._id)), stockBefore);

    // Ratings: every reviewed product reflects its approved reviews (the real one included)
    const reviewed = [...new Set([...activity.reviews.map((r) => r.productId), productIds[0]])];
    for (const id of reviewed) {
        const approved = [
            ...activity.reviews.filter((r) => r.productId === id && r.status === 'approved').map((r) => r.rating),
            ...(id === productIds[0] ? [5] : []),
        ];
        const avg = approved.length ? Math.round((approved.reduce((s, r) => s + r, 0) / approved.length) * 10) / 10 : 0;
        assert.deepEqual(await ratingOf(id), { ratingAverage: avg, ratingCount: approved.length }, `rating of ${id}`);
    }

    // Remove
    const removed = await withTransaction((tx) => removeDummyActivity(tx));
    assert.deepEqual(removed, {
        users: activity.users.length,
        orders: activity.orders.length + 1,
        payments: activity.payments.length + 1,
        reviews: activity.reviews.length,
        ratedProducts: new Set(activity.reviews.map((r) => r.productId)).size,
    });
    assert.equal(await hasDummyUsers(), false);
    assert.deepEqual(await countDummyActivity(), { users: 0, orders: 0, payments: 0, reviews: 0 });
    // Child rows went with their parents
    assert.equal(await countRows(userAddresses), 0);
    assert.equal(await countRows(userWishlist), 0);
    assert.equal(await countRows(orderItems), 0);
    // Real data is still there
    assert.deepEqual((await db.select({ _id: orders._id }).from(orders).orderBy(asc(orders._id))).map((r) => r._id), [realOrder, lowercaseOrder].sort());
    assert.equal(await countRows(payments), 2);
    assert.equal((await db.select().from(users)).length, 1);
    for (const id of reviewed) {
        assert.deepEqual(await ratingOf(id), id === productIds[0] ? { ratingAverage: 5, ratingCount: 1 } : { ratingAverage: 0, ratingCount: 0 });
    }
});

test('a refused row writes nothing (the whole seed is one transaction, which is also how a dry run rolls back)', opts, async () => {
    await testDb.truncate('reviews', 'payments', 'order_items', 'orders', 'user_wishlist', 'user_addresses', 'users', 'products');
    for (let i = 0; i < 10; i++) await addProduct({ name: `Item ${i}` });
    const activity = generateDummyActivity(await loadSourceProducts(), { users: 8, seed: 2, now: new Date() });
    // Make the last review invalid for its table (title is VARCHAR(120)), after everything else was inserted
    const broken = { ...activity, reviews: [...activity.reviews, { ...activity.reviews[0], _id: newId(), userId: activity.users[1]._id, title: 'x'.repeat(500) }] };
    await assert.rejects(withTransaction((tx) => insertDummyActivity(tx, broken, 'hash')));
    assert.equal(await hasDummyUsers(), false);
    assert.equal(await countRows(orders), 0);
    assert.equal(await countRows(payments), 0);

    // A rolled-back run leaves no trace either, and a later real run works
    await assert.rejects(withTransaction(async (tx) => {
        await insertDummyActivity(tx, activity, 'hash');
        throw new Error('dry run');
    }), /dry run/);
    assert.equal(await hasDummyUsers(), false);
    await withTransaction((tx) => insertDummyActivity(tx, activity, 'hash'));
    assert.equal((await countDummyActivity()).users, 8);
    const approved = [...new Set(activity.reviews.filter((r) => r.status === 'approved').map((r) => r.productId))];
    for (const id of approved) assert.ok((await ratingOf(id)).ratingCount > 0);
});
