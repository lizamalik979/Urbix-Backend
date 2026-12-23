/**
 * Site content blocks (GET / PUT /api/v1/content/:key) and newsletter subscriptions on MySQL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp } from './http.js';
import { db } from '../../src/db/pool.js';
import { newsletterSubscribers, siteContent } from '../../src/db/schema/catalog.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const KEY = 'product-listing';
const banner = { eyebrow: 'New', title: 'Fresh picks', description: 'Line one\r\n\r\n\r\nLine two', image: 'https://cdn.example/b.jpg' };

test('content: 404 before it is set up, then created by the first PUT', opts, async () => {
    const missing = await api.get(`/api/v1/content/${KEY}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.message, 'Content not found');

    const admin = await createTestAdmin();
    const res = await api.put(`/api/v1/content/${KEY}`, { banner }, { token: admin.adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Content saved');
    assert.deepEqual(res.body.data, {
        banner: { eyebrow: 'New', title: 'Fresh picks', description: 'Line one\n\nLine two', image: 'https://cdn.example/b.jpg' }
    });

    const read = await api.get(`/api/v1/content/${KEY.toUpperCase()}`);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.data, res.body.data);
});

test('content: only the fields sent are replaced; banner null is stored as null', opts, async () => {
    const admin = await createTestAdmin();
    const auth = { token: admin.adminToken };
    await api.put(`/api/v1/content/${KEY}`, { banner }, auth);
    const promos = [{ title: 'Deal', image: 'https://cdn.example/p.jpg', href: '/products?category=Tea' }];
    const second = await api.put(`/api/v1/content/${KEY}`, { promos, allProductsImage: 'https://cdn.example/all.jpg' }, auth);
    assert.equal(second.status, 200);
    assert.equal(second.body.data.banner.title, 'Fresh picks');
    assert.deepEqual(second.body.data.promos, [{ id: '1', title: 'Deal', image: 'https://cdn.example/p.jpg', ctaLabel: '', href: '/products?category=Tea' }]);
    assert.equal(second.body.data.allProductsImage, 'https://cdn.example/all.jpg');

    const cleared = await api.put(`/api/v1/content/${KEY}`, { banner: null }, auth);
    assert.equal(cleared.status, 200);
    assert.ok('banner' in cleared.body.data);
    assert.equal(cleared.body.data.banner, null);
    assert.equal(cleared.body.data.promos.length, 1);

    const rows = await db.select().from(siteContent).where(eq(siteContent.key, KEY));
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].data, cleared.body.data);
});

test('content: concurrent first writes of different fields keep both', opts, async () => {
    await testDb.truncate('site_content');
    const admin = await createTestAdmin();
    const auth = { token: admin.adminToken };
    const results = await Promise.all([
        api.put(`/api/v1/content/${KEY}`, { banner }, auth),
        api.put(`/api/v1/content/${KEY}`, { allProductsImage: 'https://cdn.example/x.jpg' }, auth)
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    const read = await api.get(`/api/v1/content/${KEY}`);
    assert.equal(read.body.data.banner.title, 'Fresh picks');
    assert.equal(read.body.data.allProductsImage, 'https://cdn.example/x.jpg');
});

test('content: validation, unknown blocks and auth', opts, async () => {
    const admin = await createTestAdmin();
    const auth = { token: admin.adminToken };
    const unknown = await api.put('/api/v1/content/home', { banner }, auth);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.message, "Unknown content block 'home'");
    const empty = await api.put(`/api/v1/content/${KEY}`, {}, auth);
    assert.equal(empty.status, 400);
    assert.equal(empty.body.message, 'Send at least one of banner, allProductsImage or promos');
    const badHref = await api.put(`/api/v1/content/${KEY}`, { promos: [{ title: 'x', image: 'https://a/b', href: 'javascript:alert(1)' }] }, auth);
    assert.equal(badHref.status, 400);
    const tooMany = await api.put(`/api/v1/content/${KEY}`, { promos: Array(5).fill({ title: 'x', image: 'https://a/b', href: '/' }) }, auth);
    assert.equal(tooMany.status, 400);

    assert.equal((await api.put(`/api/v1/content/${KEY}`, { banner })).status, 401);
    const shopper = await createTestUser();
    assert.equal((await api.put(`/api/v1/content/${KEY}`, { banner }, { token: shopper.adminToken })).status, 403);
});

test('newsletter: subscribe stores the normalised email once; repeats are a quiet no-op', opts, async () => {
    const first = await api.post('/api/v1/newsletter/subscribe', { email: '  Fan@Example.COM ' });
    assert.equal(first.status, 200);
    assert.equal(first.body.message, "You're subscribed. Watch your inbox for offers.");
    assert.equal(first.body.data, null);

    const [row] = await db.select().from(newsletterSubscribers).where(eq(newsletterSubscribers.email, 'fan@example.com'));
    assert.equal(row.email, 'fan@example.com');
    assert.equal(row.source, 'storefront');

    const results = await Promise.all(Array.from({ length: 3 }, () => api.post('/api/v1/newsletter/subscribe', { email: 'fan@example.com' })));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
    const rows = await db.select().from(newsletterSubscribers);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]._id, row._id);
    assert.equal(rows[0].createdAt.getTime(), row.createdAt.getTime());

    const bad = await api.post('/api/v1/newsletter/subscribe', { email: 'not-an-email' });
    assert.equal(bad.status, 400);
});
