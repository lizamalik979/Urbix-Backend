import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { findSubCategory, conflictingSubCategory } from '../src/utils/subCategories.js';

const subs = [
    { _id: 'a1', name: 'Chips & Crisps', slug: 'chips-crisps' },
    { _id: 'b2', name: 'Namkeen', slug: 'namkeen' }
];

describe('findSubCategory', () => {
    test('matches the name in any case', () => {
        assert.equal(findSubCategory(subs, 'chips & crisps')?._id, 'a1');
        assert.equal(findSubCategory(subs, '  NAMKEEN ')?._id, 'b2');
    });

    test('matches the slug, or text that slugifies to it', () => {
        assert.equal(findSubCategory(subs, 'chips-crisps')?._id, 'a1');
        assert.equal(findSubCategory(subs, 'Chips Crisps')?._id, 'a1');
    });

    test('returns undefined for unknown or blank values', () => {
        assert.equal(findSubCategory(subs, 'Cookies'), undefined);
        assert.equal(findSubCategory(subs, '   '), undefined);
        assert.equal(findSubCategory([], 'Namkeen'), undefined);
    });
});

describe('conflictingSubCategory', () => {
    test('finds a clash on name (any case) or slug', () => {
        assert.equal(conflictingSubCategory(subs, { name: 'namkeen', slug: 'savoury' })?._id, 'b2');
        assert.equal(conflictingSubCategory(subs, { name: 'Crisps', slug: 'chips-crisps' })?._id, 'a1');
    });

    test('ignores the sub-category being updated', () => {
        assert.equal(conflictingSubCategory(subs, { name: 'Namkeen', slug: 'namkeen' }, 'b2'), undefined);
        assert.equal(conflictingSubCategory(subs, { name: 'Namkeen' }, 'a1')?._id, 'b2');
    });

    test('no clash for new values or when nothing changes', () => {
        assert.equal(conflictingSubCategory(subs, { name: 'Cookies', slug: 'cookies' }), undefined);
        assert.equal(conflictingSubCategory(subs, {}), undefined);
    });
});
