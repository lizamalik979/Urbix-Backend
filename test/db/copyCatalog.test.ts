/** Copy area "catalog" against a real database: rows round-trip and verify() passes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc, sql } from 'drizzle-orm';
import { ObjectId } from 'bson';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/tx.js';
import { IssueLog, RowWriter, memorySource } from '../../src/db/copy/framework.js';
import { catalogArea } from '../../src/db/copy/catalog.js';
import { categories, newsletterSubscribers, reviews, siteContent, subCategories } from '../../src/db/schema/catalog.js';

const testDb = useTestDatabase();

const at = new Date('2025-03-04T05:06:07.089Z');
const later = new Date('2025-06-01T10:20:30.456Z');
const catId = new ObjectId();
const legacyCatId = new ObjectId();
const subA = new ObjectId();
const subB = new ObjectId();
const approver = new ObjectId();
const tokenReviewId = new ObjectId();
const pendingReviewId = new ObjectId();

const collections = {
    categories: [
        {
            _id: catId, name: 'Tea & Coffee', slug: 'tea-coffee', description: 'Hot drinks', image: 'https://img/x.png', emoji: '☕',
            createdAt: at, updatedAt: later, __v: 0,
            subCategories: [
                { _id: subA, name: 'Green tea', slug: 'green-tea', description: 'Leafy 🍃', image: '', emoji: '🍵', createdAt: at, updatedAt: later },
                { _id: subB, name: 'Black tea', slug: 'black-tea' },
            ],
        },
        // legacy: no timestamps, no slug, no optional fields
        { _id: legacyCatId, name: 'Snacks' },
    ],
    reviews: [
        {
            _id: tokenReviewId, productId: new ObjectId(), userId: new ObjectId(), userName: 'Ravi', rating: 4.5, title: 'Lovely 😍',
            comment: 'Great\nsecond line', verifiedPurchase: true, status: 'approved', isApproved: true, approvalToken: 'AbCdEF0123abcdef',
            approvalTokenExpiresAt: later, approvedBy: approver, approvedByEmail: 'Admin', approvedAt: later, rejectionReason: '',
            createdAt: at, updatedAt: later,
        },
        {
            _id: pendingReviewId, productId: new ObjectId(), userId: new ObjectId(), userName: 'Mina', rating: 2, title: '',
            comment: 'Meh', verifiedPurchase: false, status: 'pending', isApproved: false, approvedByEmail: '', rejectionReason: '',
            createdAt: at, updatedAt: at,
        },
        // disagreeing flags, kept as stored
        {
            _id: new ObjectId(), productId: new ObjectId(), userId: new ObjectId(), userName: 'Odd', rating: 5, comment: 'ok',
            status: 'rejected', isApproved: true, rejectionReason: 'spam', createdAt: at, updatedAt: at,
        },
        // legacy: no status (approved via isApproved), no timestamps
        { _id: new ObjectId(), productId: new ObjectId(), userId: new ObjectId(), userName: 'Old', rating: 3, comment: 'old', isApproved: true },
    ],
    sitecontents: [
        {
            _id: new ObjectId(), key: 'product-listing', __v: 0, createdAt: at, updatedAt: later,
            data: { banner: { eyebrow: 'New', title: 'Fresh 🎉', description: 'a\n\nb', image: '' }, promos: [{ id: '1', title: 'x', href: '/p' }], allProductsImage: null },
        },
    ],
    newslettersubscribers: [{ _id: new ObjectId(), email: 'someone@example.com', source: 'footer', createdAt: at, updatedAt: at }],
};

test('catalog copy writes every row, values round-trip and verify passes', { skip: testDb.skip }, async () => {
    const source = memorySource(collections);
    const issues = new IssueLog();
    const counts = await withTransaction(async (tx) => {
        const writer = new RowWriter(tx, 2);
        await catalogArea.copy({ source, writer, issues });
        await writer.flush();
        return writer.counts();
    });
    assert.deepEqual(issues.errors(), []);
    assert.deepEqual(counts, { categories: 2, sub_categories: 2, reviews: 4, site_content: 1, newsletter_subscribers: 1 });

    const checks = await catalogArea.verify({ source, exec: db });
    const failing = checks.filter((c) => String(c.expected) !== String(c.actual));
    assert.deepEqual(failing, []);
    assert.ok(checks.length >= 10);

    const cats = await db.select().from(categories).orderBy(asc(categories._id));
    const tea = cats.find((c) => c._id === catId.toHexString())!;
    assert.equal(tea.emoji, '☕');
    assert.equal(tea.createdAt.toISOString(), at.toISOString());
    assert.equal(tea.updatedAt.toISOString(), later.toISOString());
    const snacks = cats.find((c) => c._id === legacyCatId.toHexString())!;
    assert.equal(snacks.slug, 'snacks');
    assert.equal(snacks.description, '');
    assert.equal(snacks.createdAt.getTime(), legacyCatId.getTimestamp().getTime());

    const subs = await db.select().from(subCategories).orderBy(asc(subCategories.position));
    assert.deepEqual(subs.map((s) => [s._id, s.categoryId, s.position]), [
        [subA.toHexString(), catId.toHexString(), 0],
        [subB.toHexString(), catId.toHexString(), 1],
    ]);
    assert.equal(subs[0].description, 'Leafy 🍃');
    assert.equal(subs[0].emoji, '🍵');
    assert.equal(subs[0].createdAt?.toISOString(), at.toISOString());
    assert.equal(subs[1].createdAt, null);
    assert.equal(subs[1].updatedAt, null);

    const revs = await db.select().from(reviews);
    const withToken = revs.find((r) => r._id === tokenReviewId.toHexString())!;
    assert.equal(withToken.rating, 4.5);
    assert.equal(withToken.title, 'Lovely 😍');
    assert.equal(withToken.comment, 'Great\nsecond line');
    assert.equal(withToken.verifiedPurchase, true);
    assert.equal(withToken.isApproved, true);
    assert.equal(withToken.approvalToken, 'AbCdEF0123abcdef');
    assert.equal(withToken.approvalTokenExpiresAt?.toISOString(), later.toISOString());
    assert.equal(withToken.approvedBy, approver.toHexString());
    // the token column compares byte for byte
    const [caseRows] = (await db.execute(sql`SELECT COUNT(*) AS n FROM reviews WHERE approval_token = ${'abcdef0123abcdef'}`)) as unknown as [Array<{ n: number }>];
    assert.equal(Number(caseRows[0].n), 0);
    const pending = revs.find((r) => r._id === pendingReviewId.toHexString())!;
    assert.equal(pending.verifiedPurchase, false);
    assert.equal(pending.approvalToken, null);
    assert.equal(pending.approvedBy, null);
    assert.equal(pending.approvedAt, null);
    assert.equal(revs.filter((r) => r.status === 'rejected' && r.isApproved).length, 1);
    assert.equal(revs.filter((r) => r.userName === 'Old' && r.status === 'approved').length, 1);

    const [content] = await db.select().from(siteContent);
    assert.deepEqual(content.data, collections.sitecontents[0].data);
    assert.equal(content.updatedAt.toISOString(), later.toISOString());

    const [subscriber] = await db.select().from(newsletterSubscribers);
    assert.equal(subscriber.source, 'footer');
});

test('verify notices a changed row', { skip: testDb.skip }, async () => {
    const source = memorySource(collections);
    await db.execute(sql`UPDATE reviews SET status = 'pending' WHERE id = ${tokenReviewId.toHexString()}`);
    await db.execute(sql`UPDATE site_content SET data = JSON_SET(data, '$.banner.title', 'changed')`);
    const failing = (await catalogArea.verify({ source, exec: db })).filter((c) => String(c.expected) !== String(c.actual)).map((c) => c.name);
    assert.ok(failing.includes("reviews with status 'approved'"));
    assert.ok(failing.includes('site_content data JSON (hash)'));
});
