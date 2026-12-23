import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { IdAudit, findReferences, idKey, walkEmbeddedIds } from '../src/utils/idAudit.js';

const oid = () => new mongoose.Types.ObjectId();

describe('idKey', () => {
    test('ObjectIds become their hex string', () => {
        const id = oid();
        assert.deepEqual(idKey(id), { key: id.toHexString(), format: 'objectId' });
    });

    test('24-character hex text is lowercased, as SQL will store it', () => {
        assert.deepEqual(idKey('65A1B2C3D4E5F60718293A4B'), { key: '65a1b2c3d4e5f60718293a4b', format: 'hexString' });
    });

    test('anything else does not fit CHAR(24)', () => {
        assert.equal(idKey('payment-jobs')?.format, 'other');
        assert.equal(idKey(42)?.format, 'other');
        assert.notEqual(idKey(42)?.key, idKey('42')?.key);
    });

    test('no ID', () => {
        assert.equal(idKey(null), null);
        assert.equal(idKey(undefined), null);
    });
});

describe('walkEmbeddedIds', () => {
    test('finds IDs in lists and nested lists, but not the document\'s own', () => {
        const seen: string[] = [];
        walkEmbeddedIds(
            {
                _id: oid(),
                items: [{ _id: oid(), productId: oid() }, { _id: oid() }],
                messages: [{ _id: oid(), products: [{ _id: oid() }, { name: 'no id' }] }],
                shippingAddress: { _id: oid(), city: 'Pune' },
                createdAt: new Date()
            },
            (path, at) => seen.push(`${path} @ ${at}`)
        );
        assert.deepEqual(seen, [
            'items[] @ items[0]',
            'items[] @ items[1]',
            'messages[] @ messages[0]',
            'messages[].products[] @ messages[0].products[0]',
            'shippingAddress @ shippingAddress'
        ]);
    });

    test('does not walk into ObjectIds or Dates', () => {
        const seen: string[] = [];
        walkEmbeddedIds({ _id: oid(), ref: oid(), when: new Date() }, (path) => seen.push(path));
        assert.deepEqual(seen, []);
    });
});

describe('IdAudit', () => {
    test('an embedded ID copied into another document is a duplicate', () => {
        const shared = oid();
        const audit = new IdAudit();
        const a = { _id: oid(), items: [{ _id: shared }, { _id: oid() }] };
        const b = { _id: oid(), items: [{ _id: oid() }, { _id: shared }] };
        audit.addDocument('orders', a);
        audit.addDocument('orders', b);

        const duplicates = audit.getDuplicates();
        assert.equal(duplicates.length, 1);
        assert.deepEqual(duplicates[0], {
            collection: 'orders',
            path: 'items[]',
            id: shared.toHexString(),
            locations: [`${a._id.toHexString()} items[0]`, `${b._id.toHexString()} items[1]`]
        });
    });

    test('the same ID twice in one document is a duplicate too', () => {
        const shared = oid();
        const audit = new IdAudit();
        audit.addDocument('categories', { _id: oid(), subCategories: [{ _id: shared }, { _id: shared }] });
        assert.equal(audit.getDuplicates()[0]?.locations.length, 2);
    });

    test('the same ID in different tables is fine', () => {
        const shared = oid();
        const audit = new IdAudit();
        audit.addDocument('orders', { _id: shared, items: [{ _id: shared }] });
        audit.addDocument('users', { _id: shared, addresses: [{ _id: shared }] });
        assert.deepEqual(audit.getDuplicates(), []);
    });

    test('hex text IDs that differ only in case collide', () => {
        const audit = new IdAudit();
        audit.addDocument('legacy', { _id: '65a1b2c3d4e5f60718293a4b' });
        audit.addDocument('legacy', { _id: '65A1B2C3D4E5F60718293A4B' });
        assert.equal(audit.getDuplicates().length, 1);
    });

    test('counts formats and null IDs per table', () => {
        const audit = new IdAudit();
        audit.addDocument('joblocks', { _id: 'payment-jobs' });
        audit.addDocument('users', { _id: oid(), addresses: [{ _id: oid() }, { _id: null }] });
        const groups = audit.getGroups();
        assert.deepEqual(
            groups.map((g) => [g.collection, g.path, g.ids, g.missing, g.formats.other]),
            [
                ['joblocks', '', 1, 0, 1],
                ['users', '', 1, 0, 0],
                ['users', 'addresses[]', 1, 1, 0]
            ]
        );
        assert.deepEqual(groups[0]?.otherSamples, ['payment-jobs']);
    });
});

describe('findReferences', () => {
    test('finds ObjectId values, IDs in text and object keys, but not _id fields', () => {
        const id = oid();
        const hex = id.toHexString();
        const found: string[] = [];
        findReferences(
            {
                _id: id,
                items: [{ _id: id, productId: id }],
                link: `/products/${hex.toUpperCase()}?ref=home`,
                cartData: { [hex]: { '500 g': 2 } },
                other: oid()
            },
            new Set([hex]),
            (at, ref, how) => found.push(`${at} ${how} ${ref === hex}`)
        );
        assert.deepEqual(found, ['items[0].productId value true', 'link text true', `cartData.${hex} key true`]);
    });
});
