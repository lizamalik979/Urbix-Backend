/** Copy area "catalog": document → row transforms, without a database. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'bson';
import { IssueLog, copyToMemory } from '../src/db/copy/framework.js';
import {
    catalogArea,
    categoryRows,
    newsletterRow,
    reviewContradicts,
    reviewRow,
    reviewStatusOf,
    siteContentRow,
    stableStringify,
} from '../src/db/copy/catalog.js';

const id = () => new ObjectId();
const at = new Date('2025-03-04T05:06:07.089Z');
const messages = (log: IssueLog, level?: 'error' | 'fixed') =>
    log.issues.filter((i) => !level || i.level === level).map((i) => `${i.table}: ${i.message}`);

const category = (extra: Record<string, unknown> = {}) => ({
    _id: id(), name: 'Tea & Coffee', slug: 'tea-coffee', description: 'Hot drinks', image: 'https://x/y.png', emoji: '☕',
    createdAt: at, updatedAt: at, __v: 0, ...extra,
});

const review = (extra: Record<string, unknown> = {}) => ({
    _id: id(), productId: id(), userId: id(), userName: 'Asha', rating: 4, title: 'Nice', comment: 'Good tea',
    verifiedPurchase: true, status: 'approved', isApproved: true, approvedByEmail: 'Admin', rejectionReason: '',
    approvedAt: at, createdAt: at, updatedAt: at, ...extra,
});

test('a category keeps its fields, id lowercased hex, and has no sub-categories when the list is absent', () => {
    const log = new IssueLog();
    const doc = category();
    const { category: row, subCategories } = categoryRows(doc, log);
    assert.equal(row._id, doc._id.toHexString());
    assert.equal(row.slug, 'tea-coffee');
    assert.equal(row.emoji, '☕');
    assert.equal(row.createdAt?.getTime(), at.getTime());
    assert.deepEqual(subCategories, []);
    assert.deepEqual(log.issues, []);
});

test('sub-categories keep their _id and list order; missing timestamps stay NULL', () => {
    const log = new IssueLog();
    const subA = { _id: id(), name: 'Green tea', slug: 'green-tea', description: '', image: '', emoji: '', createdAt: at, updatedAt: at };
    const subB = { _id: id(), name: 'Black Tea', slug: 'black-tea' };
    const doc = category({ subCategories: [subA, subB] });
    const { subCategories } = categoryRows(doc, log);
    assert.deepEqual(subCategories.map((s) => [s._id, s.position, s.categoryId]), [
        [subA._id.toHexString(), 0, doc._id.toHexString()],
        [subB._id.toHexString(), 1, doc._id.toHexString()],
    ]);
    assert.equal(subCategories[0].createdAt?.getTime(), at.getTime());
    assert.equal(subCategories[1].createdAt, null);
    assert.equal(subCategories[1].updatedAt, null);
    assert.equal(subCategories[1].description, '');
    assert.deepEqual(log.issues, []);
});

test('legacy category: missing timestamps come from the id, a missing slug is generated like the model does', () => {
    const log = new IssueLog();
    const doc = { _id: id(), name: '  Snacks & Chips ' };
    const { category: row } = categoryRows(doc, log);
    assert.equal(row.slug, 'snacks-chips');
    assert.equal(row.description, '');
    assert.equal(row.createdAt?.getTime(), Math.floor(doc._id.getTimestamp().getTime() / 1000) * 1000);
    assert.equal(row.updatedAt?.getTime(), row.createdAt?.getTime());
    assert.equal(log.errors().length, 0);
    assert.equal(messages(log, 'fixed').length, 3);
});

test('a sub-category without a slug gets one from its name', () => {
    const log = new IssueLog();
    const { subCategories } = categoryRows(category({ subCategories: [{ _id: id(), name: 'Chips & Crisps' }] }), log);
    assert.equal(subCategories[0].slug, 'chips-crisps');
    assert.deepEqual(messages(log, 'fixed'), ['sub_categories: slug missing: generated from the name (as the model does on save)']);
});

test('bad category data is reported, not cut or dropped', () => {
    const log = new IssueLog();
    categoryRows(category({ name: 'x'.repeat(101), emoji: { bad: true }, subCategories: [{ name: 'No id' }, 'junk'] }), log);
    const errors = messages(log, 'error');
    assert.ok(errors.includes('categories: name is 101 characters, the column holds 100'));
    assert.ok(errors.includes('categories: emoji: expected text, found an object'));
    assert.ok(errors.includes('sub_categories: _id is missing'));
    assert.ok(errors.some((m) => m.startsWith('sub_categories: expected a sub-category object')));

    const log2 = new IssueLog();
    categoryRows(category({ subCategories: 'not a list' }), log2);
    assert.deepEqual(messages(log2, 'error'), ['sub_categories: subCategories: expected a list, found string "not a list"']);
});

test('a review keeps every field; the approval token keeps its case', () => {
    const log = new IssueLog();
    const approver = id();
    const doc = review({ rating: 3.5, approvalToken: 'AbCdEf0123', approvalTokenExpiresAt: at, approvedBy: approver });
    const row = reviewRow(doc, log);
    assert.equal(row.rating, 3.5);
    assert.equal(row.approvalToken, 'AbCdEf0123');
    assert.equal(row.approvedBy, approver.toHexString());
    assert.equal(row.status, 'approved');
    assert.equal(row.isApproved, true);
    assert.equal(row.verifiedPurchase, true);
    assert.equal(row.productId, doc.productId.toHexString());
    assert.deepEqual(log.issues, []);
});

test('a pending review without optional fields', () => {
    const log = new IssueLog();
    const row = reviewRow(review({ status: 'pending', isApproved: false, approvedAt: undefined, approvedByEmail: undefined, title: undefined, rejectionReason: undefined, verifiedPurchase: undefined }), log);
    assert.equal(row.approvedAt, null);
    assert.equal(row.approvedBy, null);
    assert.equal(row.approvalToken, null);
    assert.equal(row.approvedByEmail, '');
    assert.equal(row.title, '');
    assert.equal(row.verifiedPurchase, false);
    assert.deepEqual(log.issues, []);
});

test('status and isApproved: stored values are kept even when they disagree; a missing one is derived', () => {
    const disagree = new IssueLog();
    const row = reviewRow(review({ status: 'pending', isApproved: true }), disagree);
    assert.equal(row.status, 'pending');
    assert.equal(row.isApproved, true);
    assert.equal(reviewContradicts(row), true);
    assert.deepEqual(disagree.issues, []);

    const legacy = new IssueLog();
    const a = reviewStatusOf({ isApproved: true }, { issues: legacy, table: 'reviews', at: 'x' });
    assert.deepEqual(a, { status: 'approved', isApproved: true });
    const b = reviewStatusOf({ status: 'rejected' }, { issues: legacy, table: 'reviews', at: 'x' });
    assert.deepEqual(b, { status: 'rejected', isApproved: false });
    const c = reviewStatusOf({}, { issues: legacy, table: 'reviews', at: 'x' });
    assert.deepEqual(c, { status: 'pending', isApproved: false });
    assert.equal(legacy.issues.length, 3);
    assert.ok(legacy.issues.every((i) => i.level === 'fixed'));
});

test('bad review data is reported', () => {
    const log = new IssueLog();
    reviewRow(review({ status: 'spam', rating: 'five', userId: 'nope', comment: undefined, approvalToken: 'x'.repeat(129), isApproved: 'yes' }), log);
    const errors = messages(log, 'error');
    assert.ok(errors.some((m) => m.includes('status: "spam" is not one of')));
    assert.ok(errors.some((m) => m.includes('rating: "five" is not a number')));
    assert.ok(errors.some((m) => m.includes('userId: "nope" is not a 24-hex ID')));
    assert.ok(errors.includes('reviews: comment is missing'));
    assert.ok(errors.includes('reviews: approvalToken is 129 characters, the column holds 128'));
    assert.ok(errors.some((m) => m.startsWith('reviews: isApproved: expected true/false')));
});

test('site content: data becomes plain JSON; a missing data is {}; a non-object is reported', () => {
    const log = new IssueLog();
    const ref = id();
    const row = siteContentRow({ _id: id(), key: 'product-listing', data: { banner: { title: 'Hi 🎉', image: '' }, ref, when: at, promos: [] }, createdAt: at, updatedAt: at }, log);
    assert.deepEqual(row.data, { banner: { title: 'Hi 🎉', image: '' }, ref: ref.toHexString(), when: at.toISOString(), promos: [] });
    assert.deepEqual(log.issues, []);

    const empty = new IssueLog();
    assert.deepEqual(siteContentRow({ _id: id(), key: 'k', createdAt: at, updatedAt: at }, empty).data, {});
    assert.deepEqual(messages(empty), ['site_content: data missing: stored as {} (the model default)']);

    const bad = new IssueLog();
    siteContentRow({ _id: id(), key: 'k', data: ['a'], createdAt: at, updatedAt: at }, bad);
    siteContentRow({ _id: id(), key: 'k2', data: { pattern: /x/ }, createdAt: at, updatedAt: at }, bad);
    assert.equal(bad.errors().length, 2);
});

test('newsletter subscriber: source defaults to storefront', () => {
    const log = new IssueLog();
    const row = newsletterRow({ _id: id(), email: 'a@b.co', createdAt: at, updatedAt: at }, log);
    assert.equal(row.source, 'storefront');
    assert.deepEqual(log.issues, []);
    newsletterRow({ _id: id(), email: '' }, log);
    assert.ok(messages(log, 'error').includes('newsletter_subscribers: email is missing'));
});

test('copy: unique keys across documents are reported and the duplicates are not written', async () => {
    const productId = id();
    const userId = id();
    const sub = { _id: id(), name: 'A', slug: 'a' };
    const { counts, issues } = await copyToMemory(catalogArea, {
        categories: [category({ slug: 'tea' }), category({ slug: 'Tea', subCategories: [sub] }), category({ slug: 'coffee', subCategories: [sub] })],
        reviews: [review({ productId, userId }), review({ productId, userId }), review()],
        sitecontents: [{ _id: id(), key: 'home', data: {}, createdAt: at, updatedAt: at }],
        newslettersubscribers: [
            { _id: id(), email: 'a@b.co', createdAt: at, updatedAt: at },
            { _id: id(), email: 'A@b.co', createdAt: at, updatedAt: at },
        ],
    });
    const errors = issues.filter((i) => i.level === 'error').map((i) => `${i.table}: ${i.message.replace(/ by .*/, '')}`);
    assert.deepEqual(errors.sort(), [
        'categories: duplicate slug: already used',
        'newsletter_subscribers: duplicate email: already used',
        'reviews: duplicate review for this product and user: already used',
        'sub_categories: duplicate sub-category _id: already used',
    ]);
    assert.deepEqual(counts, { categories: 1, reviews: 2, site_content: 1, newsletter_subscribers: 1 });
});

test('stableStringify ignores key order', () => {
    assert.equal(stableStringify({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } }), stableStringify({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
});
