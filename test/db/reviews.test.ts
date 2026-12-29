/**
 * Reviews on MySQL: submitting (verified purchases only), the storefront list and breakdown, the shopper's own
 * review, admin moderation, the one-time email links, deletion, and products.rating_* kept in step.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp, type TestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { reviews } from '../../src/db/schema/catalog.js';
import { products } from '../../src/db/schema/products.js';
import { orders, orderItems } from '../../src/db/schema/commerce.js';

// Never send real mail from tests (the console fallback is used instead)
for (const key of ['SMTP_HOST', 'SMTP_USER', 'GMAIL_USER', 'GMAIL_PASS', 'GMAIL_APP_PASSWORD']) process.env[key] = '';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

const insertProduct = async (name = 'Masala Chai') => {
    const _id = newId();
    await db.insert(products).values({ _id, name, price: 250, image: ['https://cdn.example/chai.jpg'], category: 'Tea', date: Date.now() });
    return _id;
};

const insertOrder = async (
    userId: string,
    productId: string,
    { paymentStatus = 'Paid', fulfillmentStatus = 'Placed' }: { paymentStatus?: 'Paid' | 'Unpaid' | 'Refunded'; fulfillmentStatus?: 'Pending' | 'Placed' | 'Delivered' | 'Cancelled' } = {}
) => {
    const orderId = newId();
    await db.insert(orders).values({
        _id: orderId, userId, subTotal: 250, grandTotal: 250, paymentStatus, fulfillmentStatus,
        shipFirstName: 'A', shipPhone: '9999999999', shipStreet: 'S', shipCity: 'Pune', shipState: 'MH', shipZipcode: '411001', shipCountry: 'India'
    });
    await db.insert(orderItems).values({ orderId, position: 0, productId, quantity: 1, priceAtTimeOfPurchase: 250 });
    return orderId;
};

/** A shopper who bought the product. */
const buyer = async (productId: string, overrides: Parameters<typeof createTestUser>[0] = {}) => {
    const user = await createTestUser(overrides);
    await insertOrder(user.row._id, productId);
    return user;
};

const submit = (user: TestUser, productId: string, body: Record<string, unknown> = {}) =>
    api.post('/api/v1/review/add', { productId, rating: 5, title: 'Lovely', comment: 'Really good tea', ...body }, { token: user.token });

const productRating = async (productId: string) => {
    const [row] = await db.select({ count: products.ratingCount, average: products.ratingAverage }).from(products).where(eq(products._id, productId));
    return row;
};

let adminUser: TestUser | null = null;
const admin = async () => (adminUser ??= await createTestAdmin({ email: 'moderator@example.test' }));

const setStatus = async (reviewId: string, status: string, extra: Record<string, unknown> = {}) =>
    api.post('/api/v1/review/admin/update-status', { reviewId, status, ...extra }, { token: (await admin()).adminToken });

test('add: verified purchases only; stored pending with a hashed, expiring token; no token in the response', opts, async () => {
    const productId = await insertProduct();
    const stranger = await createTestUser();
    const refused = await submit(stranger, productId);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.message, 'Access denied: Only customers who have placed an order for this product can submit a review.');

    // Cancelled or unpaid orders don't count; a delivered cash-on-delivery order does
    const cancelled = await createTestUser();
    await insertOrder(cancelled.row._id, productId, { fulfillmentStatus: 'Cancelled' });
    assert.equal((await submit(cancelled, productId)).status, 403);
    const unpaid = await createTestUser();
    await insertOrder(unpaid.row._id, productId, { paymentStatus: 'Unpaid', fulfillmentStatus: 'Pending' });
    assert.equal((await submit(unpaid, productId)).status, 403);
    const cod = await createTestUser();
    await insertOrder(cod.row._id, productId, { paymentStatus: 'Unpaid', fulfillmentStatus: 'Delivered' });
    assert.equal((await submit(cod, productId)).status, 201);

    const user = await buyer(productId, { name: 'Asha' });
    const res = await submit(user, productId, { title: ' Great ', comment: '  Fresh and strong  ' });
    assert.equal(res.status, 201);
    assert.equal(res.body.message, 'Review submitted successfully! It will be displayed once approved by the store admin.');
    const review = res.body.data.review;
    assert.match(review._id, /^[0-9a-f]{24}$/);
    assert.equal(review.productId, productId);
    assert.equal(review.userId, user.row._id);
    assert.equal(review.userName, 'Asha');
    assert.equal(review.rating, 5);
    assert.equal(review.title, 'Great');
    assert.equal(review.comment, 'Fresh and strong');
    assert.equal(review.verifiedPurchase, true);
    assert.equal(review.status, 'pending');
    assert.equal(review.isApproved, false);
    assert.equal(review.rejectionReason, '');
    assert.equal(review.approvedByEmail, '');
    assert.ok(!('approvalToken' in review) && !('approvalTokenExpiresAt' in review));
    assert.ok(!('approvedBy' in review) && !('approvedAt' in review));

    const [row] = await db.select().from(reviews).where(eq(reviews._id, review._id));
    assert.match(row.approvalToken!, /^[0-9a-f]{64}$/);
    const days = (row.approvalTokenExpiresAt!.getTime() - Date.now()) / 86_400_000;
    assert.ok(days > 6.9 && days <= 7, `expires in ${days} days`);

    assert.deepEqual(await productRating(productId), { count: 0, average: 0 });

    assert.equal((await submit(user, newId())).status, 404);
    assert.equal((await api.post('/api/v1/review/add', { productId, rating: 9, comment: 'abc' }, { token: user.token })).status, 400);
    assert.equal((await api.post('/api/v1/review/add', { productId, rating: 5, comment: 'abc' })).status, 401);
});

test('moderation in the panel updates the rating; resubmitting sends the review back to pending', opts, async () => {
    const productId = await insertProduct();
    const a = await buyer(productId);
    const b = await buyer(productId);
    const ra = (await submit(a, productId, { rating: 5 })).body.data.review;
    const rb = (await submit(b, productId, { rating: 4 })).body.data.review;

    const approved = await setStatus(ra._id, 'approved');
    assert.equal(approved.status, 200);
    assert.equal(approved.body.message, 'Review marked as approved successfully');
    assert.equal(approved.body.data.status, 'approved');
    assert.equal(approved.body.data.isApproved, true);
    assert.equal(approved.body.data.approvedBy, (await admin()).row._id);
    assert.equal(approved.body.data.approvedByEmail, 'moderator@example.test');
    assert.ok(approved.body.data.approvedAt);
    assert.ok(!('approvalToken' in approved.body.data));
    await setStatus(rb._id, 'approved');
    assert.deepEqual(await productRating(productId), { count: 2, average: 4.5 });

    // The panel action invalidates the email link
    const [row] = await db.select().from(reviews).where(eq(reviews._id, ra._id));
    assert.equal(row.approvalToken, null);
    assert.equal(row.approvalTokenExpiresAt, null);

    const rejected = await setStatus(rb._id, 'rejected', { rejectionReason: 'Off topic' });
    assert.equal(rejected.body.data.isApproved, false);
    assert.equal(rejected.body.data.rejectionReason, 'Off topic');
    assert.deepEqual(await productRating(productId), { count: 1, average: 5 });

    // Approving clears an earlier rejection reason
    const reapproved = await setStatus(rb._id, 'approved');
    assert.equal(reapproved.body.data.rejectionReason, '');

    // Editing an approved review takes it out of the rating until it is approved again
    const again = await submit(a, productId, { rating: 1, comment: 'Changed my mind' });
    assert.equal(again.status, 201);
    assert.equal(again.body.data.review._id, ra._id);
    assert.equal(again.body.data.review.status, 'pending');
    assert.equal(again.body.data.review.approvedByEmail, 'moderator@example.test');
    assert.deepEqual(await productRating(productId), { count: 1, average: 4 });
    assert.equal((await db.select().from(reviews).where(eq(reviews.productId, productId))).length, 2);

    assert.equal((await setStatus(newId(), 'approved')).status, 404);
    assert.equal((await setStatus(ra._id, 'bogus')).status, 400);
    assert.equal((await api.post('/api/v1/review/admin/update-status', { reviewId: ra._id, status: 'approved' }, { token: a.adminToken })).status, 403);
});

test('rating average rounds half up to one decimal', opts, async () => {
    const productId = await insertProduct();
    // 4, 4, 4, 5 → 4.25 → 4.3 (round half to even would give 4.2)
    for (const rating of [4, 4, 4, 5]) {
        const u = await buyer(productId);
        const r = (await submit(u, productId, { rating })).body.data.review;
        await setStatus(r._id, 'approved');
    }
    assert.deepEqual(await productRating(productId), { count: 4, average: 4.3 });
});

test('email links: GET shows a confirmation, POST applies it once; expired, wrong-case and used tokens fail', opts, async () => {
    const productId = await insertProduct('Ginger Tea');
    const user = await buyer(productId, { name: 'Ravi' });
    const review = (await submit(user, productId, { rating: 4 })).body.data.review;
    // The plain token only exists in the email: set a known one
    const token = crypto.randomBytes(32).toString('hex');
    await db.update(reviews).set({ approvalToken: sha256(token) }).where(eq(reviews._id, review._id));

    const page = await api.get(`/api/v1/review/mail-action?token=${token}&action=approve`);
    assert.equal(page.status, 200);
    assert.match(page.body, /Approve this review\?/);
    assert.match(page.body, /Ginger Tea/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    // Opening the link changes nothing
    assert.equal((await db.select().from(reviews).where(eq(reviews._id, review._id)))[0].status, 'pending');

    assert.equal((await api.get(`/api/v1/review/mail-action?token=${token}&action=delete`)).status, 400);
    assert.equal((await api.get(`/api/v1/review/mail-action?token=${token.toUpperCase()}&action=approve`)).status, 404);
    assert.equal((await api.post('/api/v1/review/mail-action', { token: token.toUpperCase(), action: 'approve' })).status, 404);

    const done = await api.post('/api/v1/review/mail-action', { token, action: 'approve' });
    assert.equal(done.status, 200);
    assert.match(done.body, /Review Approved Successfully!/);
    assert.match(done.body, new RegExp(`/product/${productId}`));
    const [row] = await db.select().from(reviews).where(eq(reviews._id, review._id));
    assert.equal(row.status, 'approved');
    assert.equal(row.isApproved, true);
    assert.equal(row.approvedByEmail, 'Approved via Email');
    assert.equal(row.approvalToken, null);
    assert.deepEqual(await productRating(productId), { count: 1, average: 4 });

    const reused = await api.post('/api/v1/review/mail-action', { token, action: 'reject' });
    assert.equal(reused.status, 404);
    assert.match(reused.body, /Link Expired or Already Used/);

    // An expired link
    const other = await buyer(productId);
    const second = (await submit(other, productId)).body.data.review;
    const old = crypto.randomBytes(32).toString('hex');
    await db.update(reviews).set({ approvalToken: sha256(old), approvalTokenExpiresAt: new Date(Date.now() - 1000) }).where(eq(reviews._id, second._id));
    assert.equal((await api.get(`/api/v1/review/mail-action?token=${old}&action=reject`)).status, 404);
    assert.equal((await api.post('/api/v1/review/mail-action', { token: old, action: 'reject' })).status, 404);
});

test('email links: two clicks at once apply once', opts, async () => {
    const productId = await insertProduct();
    const user = await buyer(productId);
    const review = (await submit(user, productId)).body.data.review;
    const token = crypto.randomBytes(32).toString('hex');
    await db.update(reviews).set({ approvalToken: sha256(token) }).where(eq(reviews._id, review._id));
    const results = await Promise.all([
        api.post('/api/v1/review/mail-action', { token, action: 'approve' }),
        api.post('/api/v1/review/mail-action', { token, action: 'reject' })
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 404]);
    const [row] = await db.select().from(reviews).where(eq(reviews._id, review._id));
    const winner = results.find((r) => r.status === 200)!;
    assert.equal(row.status, /Approved/.test(winner.body) ? 'approved' : 'rejected');
});

test('storefront list: approved only, newest first, paginated, with the breakdown; no moderator fields', opts, async () => {
    const productId = await insertProduct();
    const ids: string[] = [];
    for (const rating of [5, 4, 4, 2]) {
        const u = await buyer(productId);
        const r = (await submit(u, productId, { rating })).body.data.review;
        await setStatus(r._id, 'approved');
        ids.push(r._id);
    }
    const pending = await buyer(productId);
    await submit(pending, productId, { rating: 1 });

    const res = await api.get(`/api/v1/review/product/${productId}?limit=3`);
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Product reviews fetched successfully');
    assert.deepEqual(res.body.data.reviews.map((r: { _id: string }) => r._id), [...ids].reverse().slice(0, 3));
    const first = res.body.data.reviews[0];
    assert.ok(!('approvedByEmail' in first) && !('approvedBy' in first) && !('approvalToken' in first));
    assert.ok(first.approvedAt);
    assert.deepEqual(res.body.data.stats, {
        totalReviews: 4,
        averageRating: 3.8,
        breakdown: { 1: 0, 2: 1, 3: 0, 4: 2, 5: 1 },
        breakdownPercentages: { 1: 0, 2: 25, 3: 0, 4: 50, 5: 25 }
    });
    assert.deepEqual(res.body.pagination, { total: 4, page: 1, limit: 3, totalPages: 2, hasNextPage: true });

    const page2 = await api.get(`/api/v1/review/product/${productId}?limit=3&page=2`);
    assert.deepEqual(page2.body.data.reviews.map((r: { _id: string }) => r._id), [ids[0]]);

    const none = await api.get(`/api/v1/review/product/${newId()}`);
    assert.equal(none.status, 200);
    assert.equal(none.body.data.stats.totalReviews, 0);
    assert.equal((await api.get('/api/v1/review/product/nope')).status, 400);
});

test("my review: the shopper's own review (even pending) and whether they can review", opts, async () => {
    const productId = await insertProduct();
    const user = await buyer(productId);
    const before = await api.get(`/api/v1/review/my-review/${productId}`, { token: user.token });
    assert.equal(before.status, 200);
    assert.deepEqual(before.body.data, { review: null, canReview: true });

    const review = (await submit(user, productId)).body.data.review;
    const after = await api.get(`/api/v1/review/my-review/${productId}`, { token: user.token });
    assert.equal(after.body.data.review._id, review._id);
    assert.equal(after.body.data.review.status, 'pending');
    assert.ok(!('approvalToken' in after.body.data.review));

    const stranger = await createTestUser();
    const theirs = await api.get(`/api/v1/review/my-review/${productId}`, { token: stranger.token });
    assert.deepEqual(theirs.body.data, { review: null, canReview: false });
    assert.equal((await api.get(`/api/v1/review/my-review/${productId}`)).status, 401);
    assert.equal((await api.get('/api/v1/review/my-review/bad', { token: user.token })).status, 400);
});

test('admin list: counts, status filter, search, product scope, populated product and user', opts, async () => {
    await testDb.truncate('reviews');
    const productId = await insertProduct('Assam Gold');
    const otherProduct = await insertProduct('Darjeeling');
    const a = await buyer(productId, { name: 'Meera' });
    const b = await buyer(productId, { name: 'Kabir' });
    const c = await buyer(otherProduct, { name: 'Zoya' });
    const ra = (await submit(a, productId, { comment: 'Malty 100% good' })).body.data.review;
    const rb = (await submit(b, productId, { comment: 'Too strong' })).body.data.review;
    await submit(c, otherProduct, { comment: 'Floral' });
    await setStatus(ra._id, 'approved');
    await setStatus(rb._id, 'rejected');
    const auth = { token: (await admin()).adminToken };

    const all = await api.get('/api/v1/review/admin/list', auth);
    assert.equal(all.status, 200);
    assert.equal(all.body.message, 'Reviews fetched successfully for admin moderation');
    assert.deepEqual(all.body.data.counts, { all: 3, pending: 1, approved: 1, rejected: 1 });
    assert.equal(all.body.data.reviews.length, 3);
    assert.equal(all.body.pagination.total, 3);
    const meera = all.body.data.reviews.find((r: { _id: string }) => r._id === ra._id);
    assert.deepEqual(meera.productId, { _id: productId, name: 'Assam Gold', image: ['https://cdn.example/chai.jpg'], price: 250, category: 'Tea' });
    assert.deepEqual(meera.userId, { _id: a.row._id, name: 'Meera', email: a.row.email });
    assert.ok(!('approvalToken' in meera));

    const scoped = await api.get(`/api/v1/review/admin/list?productId=${productId}&status=approved`, auth);
    assert.deepEqual(scoped.body.data.counts, { all: 2, pending: 0, approved: 1, rejected: 1 });
    assert.deepEqual(scoped.body.data.reviews.map((r: { _id: string }) => r._id), [ra._id]);

    const search = await api.get(`/api/v1/review/admin/list?search=${encodeURIComponent('100%')}`, auth);
    assert.deepEqual(search.body.data.reviews.map((r: { _id: string }) => r._id), [ra._id]);
    const byName = await api.get('/api/v1/review/admin/list?search=kabir&status=rejected', auth);
    assert.deepEqual(byName.body.data.reviews.map((r: { _id: string }) => r._id), [rb._id]);

    // A deleted product shows as null
    await db.delete(products).where(eq(products._id, otherProduct));
    const pendingList = await api.get('/api/v1/review/admin/list?status=pending', auth);
    assert.equal(pendingList.body.data.reviews.length, 1);
    assert.equal(pendingList.body.data.reviews[0].productId, null);

    const shopper = await createTestUser();
    assert.equal((await api.get('/api/v1/review/admin/list', { token: shopper.adminToken })).status, 403);
});

test('delete: author or admin only; the rating is recalculated', opts, async () => {
    const productId = await insertProduct();
    const author = await buyer(productId);
    const other = await buyer(productId);
    const r1 = (await submit(author, productId, { rating: 5 })).body.data.review;
    const r2 = (await submit(other, productId, { rating: 3 })).body.data.review;
    await setStatus(r1._id, 'approved');
    await setStatus(r2._id, 'approved');
    assert.deepEqual(await productRating(productId), { count: 2, average: 4 });

    const forbidden = await api.delete(`/api/v1/review/${r1._id}`, undefined, { token: other.token });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.message, 'Access denied: You are not authorized to delete this review');

    const own = await api.delete(`/api/v1/review/${r1._id}`, undefined, { token: author.token });
    assert.equal(own.status, 200);
    assert.equal(own.body.message, 'Review deleted successfully');
    assert.deepEqual(own.body.data, {});
    assert.deepEqual(await productRating(productId), { count: 1, average: 3 });

    const byAdmin = await api.post('/api/v1/review/delete', { reviewId: r2._id }, { token: (await admin()).token });
    assert.equal(byAdmin.status, 200);
    assert.deepEqual(await productRating(productId), { count: 0, average: 0 });

    assert.equal((await api.delete(`/api/v1/review/${r1._id}`, undefined, { token: author.token })).status, 404);
    assert.equal((await api.post('/api/v1/review/delete', {}, { token: author.token })).status, 400);
    assert.equal((await api.delete('/api/v1/review/abc', undefined, { token: author.token })).status, 400);
});

test('parallel approvals and submissions keep the rating and the one-review-per-shopper rule', opts, async () => {
    const productId = await insertProduct();
    const shoppers = await Promise.all(Array.from({ length: 6 }, () => buyer(productId)));
    const submitted = await Promise.all(shoppers.map((u, i) => submit(u, productId, { rating: (i % 5) + 1 })));
    assert.ok(submitted.every((r) => r.status === 201));
    const auth = { token: (await admin()).adminToken };
    const results = await Promise.all(
        submitted.map((r) => api.post('/api/v1/review/admin/update-status', { reviewId: r.body.data.review._id, status: 'approved' }, auth))
    );
    assert.ok(results.every((r) => r.status === 200));
    // ratings 1,2,3,4,5,1 → 16 / 6 = 2.67 → 2.7
    assert.deepEqual(await productRating(productId), { count: 6, average: 2.7 });

    // The same shopper twice at once: still one review
    const twice = await Promise.all([submit(shoppers[0], productId, { rating: 2 }), submit(shoppers[0], productId, { rating: 3 })]);
    assert.deepEqual(twice.map((r) => r.status), [201, 201]);
    const mine = await db.select().from(reviews).where(eq(reviews.userId, shoppers[0].row._id));
    assert.equal(mine.length, 1);
    assert.deepEqual(await productRating(productId), { count: 5, average: 3 });
});

test('featured: approved 4-5 star reviews of every product, best then newest first, without pending ones or private fields', opts, async () => {
    await testDb.truncate('reviews');
    const [tea, rice] = [await insertProduct('Tea'), await insertProduct('Rice')];
    const add = (productId: string, userId: string, values: Partial<typeof reviews.$inferInsert>) =>
        db.insert(reviews).values({ productId, userId, userName: 'Asha', rating: 5, comment: 'Good', status: 'approved', isApproved: true, ...values });
    const [a, b, c, d, e] = [await createTestUser(), await createTestUser(), await createTestUser(), await createTestUser(), await createTestUser()];
    await add(tea, a.row._id, { userName: 'Priya Devi Sharma', comment: 'Older', createdAt: new Date('2026-01-01') });
    await add(rice, b.row._id, { rating: 4, comment: 'Four stars', createdAt: new Date('2026-03-01') });
    await add(rice, d.row._id, { comment: 'Newer', createdAt: new Date('2026-02-01') });
    await add(rice, e.row._id, { rating: 3, comment: 'Three stars' }); // not featured, but counted in the stats
    await add(tea, c.row._id, { status: 'pending', isApproved: false });
    await add(newId(), a.row._id, { rating: 1 }); // its product no longer exists

    const res = await api.get('/api/v1/review/featured');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.stats, { totalReviews: 4, averageRating: 4.3 });
    assert.deepEqual(res.body.data.reviews.map((r: any) => [r.comment, r.userName, r.product.name]), [
        ['Newer', 'Asha', 'Rice'],
        ['Older', 'Priya S.', 'Tea'],
        ['Four stars', 'Asha', 'Rice']
    ]);
    assert.equal(res.body.data.reviews[0].product.image, 'https://cdn.example/chai.jpg');
    assert.ok(!('userId' in res.body.data.reviews[0]));

    // Older products store images as { src } objects; the API still returns a plain URL
    await db.update(products).set({ image: [{ src: 'https://cdn.example/old.jpg' }] }).where(eq(products._id, rice));
    const legacy = await api.get('/api/v1/review/featured');
    assert.equal(legacy.body.data.reviews[0].product.image, 'https://cdn.example/old.jpg');

    const one = await api.get('/api/v1/review/featured?limit=1');
    assert.equal(one.body.data.reviews.length, 1);
    assert.equal(one.body.data.stats.totalReviews, 4);
});
