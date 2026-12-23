/** The users copy area's transforms (MongoDB document → MySQL rows), without a database. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'bson';
import { copyToMemory, IssueLog, type SourceDocument } from '../src/db/copy/framework.js';
import {
    cartRows,
    collationKey,
    otpRow,
    passwordResetRow,
    tokenBlacklistRow,
    UniqueGuard,
    userDocumentRows,
    userRow,
    usersArea,
} from '../src/db/copy/users.js';

const created = new Date('2025-03-04T05:06:07.089Z');
const updated = new Date('2025-06-07T08:09:10.123Z');

const userDoc = (over: Record<string, unknown> = {}): SourceDocument => ({
    _id: new ObjectId(),
    name: 'Test Shopper',
    email: 'shopper@example.test',
    emailVerified: true,
    password: '$2b$10$abcdefghijklmnopqrstuv',
    role: 'user',
    phone: '9999999999',
    pincode: '110001',
    whatsappOptIn: false,
    tokenVersion: 2,
    twoFactorEnabled: false,
    twoFactorSecret: '',
    twoFactorTempSecret: '',
    twoFactorLastStep: null,
    cartData: {},
    wishlist: [],
    addresses: [],
    twoFactorBackupCodes: [],
    createdAt: created,
    updatedAt: updated,
    __v: 0,
    ...over,
});

const messages = (log: IssueLog, level?: 'error' | 'fixed') =>
    log.issues.filter((i) => !level || i.level === level).map((i) => i.message);

test('a complete user becomes one row with every field and no issues', () => {
    const doc = userDoc({ twoFactorEnabled: true, twoFactorSecret: 'enc:v1:x', twoFactorLastStep: 58_000_123 });
    const log = new IssueLog();
    const rows = userDocumentRows(doc, log);
    assert.deepEqual(log.issues, []);
    assert.deepEqual(rows.user, {
        _id: (doc._id as ObjectId).toHexString(),
        name: 'Test Shopper',
        email: 'shopper@example.test',
        emailVerified: true,
        password: '$2b$10$abcdefghijklmnopqrstuv',
        role: 'user',
        phone: '9999999999',
        mobile: null,
        pincode: '110001',
        whatsappOptIn: false,
        tokenVersion: 2,
        twoFactorEnabled: true,
        twoFactorSecret: 'enc:v1:x',
        twoFactorTempSecret: '',
        twoFactorLastStep: 58_000_123,
        createdAt: created,
        updatedAt: updated,
    });
});

test('defaults of the model fill fields older documents lack; missing timestamps come from the id', () => {
    const id = new ObjectId();
    const log = new IssueLog();
    const row = userRow({ _id: id, name: 'Old', email: 'old@example.test', password: 'h' }, log);
    assert.equal(row.role, 'user');
    assert.equal(row.phone, '');
    assert.equal(row.pincode, null);
    assert.equal(row.emailVerified, false);
    assert.equal(row.tokenVersion, 0);
    assert.equal(row.twoFactorSecret, '');
    assert.equal(row.twoFactorLastStep, null);
    assert.equal(row.createdAt!.getTime(), id.getTimestamp().getTime());
    assert.equal(row.updatedAt!.getTime(), row.createdAt!.getTime());
    assert.deepEqual(messages(log, 'error'), []);
    assert.equal(messages(log, 'fixed').length, 2);
});

test("email: '' becomes NULL and mixed case / blanks are cleaned like the model, all reported as fixed", () => {
    const log = new IssueLog();
    assert.equal(userRow(userDoc({ email: '' }), log).email, null);
    assert.equal(userRow(userDoc({ email: '  Mixed@Example.TEST ' }), log).email, 'mixed@example.test');
    assert.equal(userRow(userDoc({ email: undefined, mobile: '' }), log).mobile, null);
    assert.equal(userRow(userDoc({ mobile: ' +919876543210 ' }), log).mobile, '+919876543210');
    assert.deepEqual(messages(log, 'error'), []);
    assert.equal(messages(log, 'fixed').length, 4);
});

test('values that do not fit are reported as errors, never cut or guessed', () => {
    const log = new IssueLog();
    const row = userRow(userDoc({ name: 'x'.repeat(101), role: 'superuser', twoFactorEnabled: 'yes', tokenVersion: 1.5, pincode: '1234567', extra: 1 }), log);
    assert.equal(row.name, 'x'.repeat(101), 'the value is kept as it is (the copy stops on errors)');
    const errors = messages(log, 'error');
    assert.equal(errors.length, 6, errors.join('\n'));
    assert.ok(errors.some((m) => m.startsWith('name is 101 characters')));
    assert.ok(errors.some((m) => m.includes('superuser')));
    assert.ok(errors.some((m) => m.startsWith('twoFactorEnabled')));
    assert.ok(errors.some((m) => m.includes('not a whole number')));
    assert.ok(errors.some((m) => m.startsWith('pincode')));
    assert.ok(errors.some((m) => m.startsWith('extra is not a field')));
    assert.ok(messages(userRowLog({ name: undefined }), 'error').includes('name is missing'));
});

const userRowLog = (over: Record<string, unknown>) => {
    const log = new IssueLog();
    userRow(userDoc(over), log);
    return log;
};

test('two accounts whose emails MySQL compares as equal are reported', () => {
    const log = new IssueLog();
    const guard = new UniqueGuard();
    userRow(userDoc({ email: 'same@example.test' }), log, guard);
    userRow(userDoc({ email: 'SAME@example.test' }), log, guard);
    userRow(userDoc({ email: 'other@example.test', mobile: '+911' }), log, guard);
    userRow(userDoc({ email: 'third@example.test', mobile: '+911' }), log, guard);
    assert.equal(messages(log, 'error').length, 2);
    assert.equal(collationKey('Éclair '), 'eclair');
});

test('addresses keep their ids, list order and timestamps; missing timestamps stay NULL', () => {
    const a1 = new ObjectId();
    const a2 = new ObjectId();
    const doc = userDoc({
        addresses: [
            { _id: a1, label: 'Work', firstName: 'A', lastName: 'B', phone: '1', street: 's', city: 'c', state: 'st', zipcode: '1', country: 'India', isDefault: false, createdAt: created, updatedAt: updated },
            { _id: a2, firstName: 'C', phone: '2', street: 's2', city: 'c2', state: 'st2', zipcode: '2', isDefault: true },
        ],
    });
    const log = new IssueLog();
    const rows = userDocumentRows(doc, log).addresses;
    assert.deepEqual(log.issues, []);
    assert.deepEqual(rows.map((r) => [r._id, r.position, r.label, r.isDefault]), [
        [a1.toHexString(), 0, 'Work', false],
        [a2.toHexString(), 1, 'Home', true],
    ]);
    assert.equal(rows[0].createdAt, created);
    assert.equal(rows[1].createdAt, null);
    assert.equal(rows[1].lastName, '');
    assert.equal(rows[1].country, 'India');
});

test('an address missing a required field or with an unknown label is reported', () => {
    const log = new IssueLog();
    userDocumentRows(userDoc({ addresses: [{ _id: new ObjectId(), label: 'Office', firstName: 'A', phone: '1', street: 's', city: 'c', state: 'st' }] }), log);
    const errors = messages(log, 'error');
    assert.ok(errors.includes('zipcode is missing'));
    assert.ok(errors.some((m) => m.includes('"Office"')));
    assert.ok(log.issues.every((i) => i.at.endsWith('addresses[0]')));
});

test('wishlist keeps list order; empty and repeated entries are left out and reported', () => {
    const p1 = new ObjectId();
    const p2 = new ObjectId();
    const log = new IssueLog();
    const rows = userDocumentRows(userDoc({ wishlist: [p2, null, p1, p2.toHexString().toUpperCase()] }), log).wishlist;
    assert.deepEqual(rows.map((r) => r.productId), [p2.toHexString(), p1.toHexString()]);
    assert.deepEqual(messages(log, 'error'), []);
    assert.equal(messages(log, 'fixed').length, 2);
    const bad = new IssueLog();
    userDocumentRows(userDoc({ wishlist: ['not-an-id'] }), bad);
    assert.equal(messages(bad, 'error').length, 1);
});

test('2FA backup codes keep their ids, order and used flag', () => {
    const c1 = new ObjectId();
    const c2 = new ObjectId();
    const log = new IssueLog();
    const rows = userDocumentRows(userDoc({ twoFactorBackupCodes: [{ _id: c1, code: 'h:v1:aa', used: true }, { _id: c2, code: 'PLAIN-1' }] }), log).backupCodes;
    assert.deepEqual(log.issues, []);
    assert.deepEqual(rows.map((r) => [r._id, r.position, r.code, r.used]), [
        [c1.toHexString(), 0, 'h:v1:aa', true],
        [c2.toHexString(), 1, 'PLAIN-1', false],
    ]);
});

test('cartData { productId: { label: qty } } becomes one line per label', () => {
    const p1 = new ObjectId().toHexString();
    const p2 = new ObjectId().toHexString();
    const log = new IssueLog();
    const rows = cartRows({ _id: new ObjectId(), cartData: { [p1]: { M: 2, L: 1 }, [p2]: { '500 ml': 3 } } }, 'u'.repeat(24), log);
    assert.deepEqual(log.issues, []);
    assert.deepEqual(rows, [
        { userId: 'u'.repeat(24), productId: p1, label: 'M', quantity: 2 },
        { userId: 'u'.repeat(24), productId: p1, label: 'L', quantity: 1 },
        { userId: 'u'.repeat(24), productId: p2, label: '500 ml', quantity: 3 },
    ]);
});

test('cart leftovers ({} after removing the last size, null, 0) are left out as fixed; legacy and broken shapes are errors', () => {
    const p = () => new ObjectId().toHexString();
    const upper = p().toUpperCase();
    const log = new IssueLog();
    const rows = cartRows({
        _id: new ObjectId(),
        cartData: { [p()]: {}, [p()]: null, [p()]: { M: 0 }, [p()]: { S: '2' }, [upper]: { M: 1 } },
    }, 'u'.repeat(24), log);
    assert.deepEqual(messages(log, 'error'), []);
    assert.equal(messages(log, 'fixed').length, 5);
    assert.deepEqual(rows.map((r) => [r.label, r.quantity]), [['S', 2], ['M', 1]]);
    assert.equal(rows[1].productId, upper.toLowerCase());

    const bad = new IssueLog();
    const none = cartRows({
        _id: new ObjectId(),
        cartData: { [p()]: 3, [p()]: { M: -1 }, [p()]: { M: 1.5 }, [p()]: { '1': { '5L': 1 } }, [p()]: { M: 'many' }, [p()]: ['M'] },
    }, 'u'.repeat(24), bad);
    assert.equal(none.length, 0);
    assert.equal(messages(bad, 'error').length, 6, messages(bad).join('\n'));
    const notObject = new IssueLog();
    cartRows({ _id: new ObjectId(), cartData: [] }, 'u'.repeat(24), notObject);
    assert.equal(messages(notObject, 'error').length, 1);
});

test('otps, password resets and logged-out tokens', () => {
    const log = new IssueLog();
    const sentAt = new Date('2025-01-01T00:00:00.001Z');
    const expiresAt = new Date('2025-01-01T00:05:00.002Z');
    const otp = otpRow({ _id: new ObjectId(), target: 'asha@example.test', channel: 'email', purpose: 'register', codeHash: 'h', attempts: 1, sentAt, expiresAt }, log);
    assert.equal(otp.target, 'asha@example.test');
    assert.equal(otp.sentAt, sentAt);
    const user = new ObjectId();
    const reset = passwordResetRow({ _id: new ObjectId(), user, tokenHash: 'a'.repeat(64), expiresAt }, log);
    assert.equal(reset.userId, user.toHexString());
    const token = tokenBlacklistRow({ _id: new ObjectId(), tokenHash: 'b'.repeat(64), expiresAt, createdAt: sentAt, updatedAt: sentAt }, log);
    assert.equal(token.expiresAt, expiresAt);
    assert.deepEqual(log.issues, []);

    const bad = new IssueLog();
    // Mobile (SMS) codes are no longer supported, and a code needs its target
    otpRow({ _id: new ObjectId(), target: '+919876543210', channel: 'mobile', purpose: 'login', codeHash: 'h', sentAt, expiresAt }, bad);
    otpRow({ _id: new ObjectId(), channel: 'email', purpose: 'register', codeHash: 'h', sentAt, expiresAt }, bad);
    passwordResetRow({ _id: new ObjectId(), tokenHash: 'c', expiresAt }, bad);
    tokenBlacklistRow({ _id: new ObjectId(), tokenHash: 'd' }, bad);
    const errors = messages(bad, 'error');
    assert.ok(errors.includes('channel: "mobile" is not one of email'), errors.join(' | '));
    assert.ok(errors.includes('purpose: "login" is not one of register'), errors.join(' | '));
    assert.ok(errors.includes('target is missing'), errors.join(' | '));
    assert.ok(errors.includes('user is missing'));
    assert.ok(errors.includes('expiresAt is missing'));
});

test('copy writes every table from the documents, parents first', async () => {
    const a = userDoc({
        addresses: [{ _id: new ObjectId(), firstName: 'A', phone: '1', street: 's', city: 'c', state: 'st', zipcode: '1' }],
        wishlist: [new ObjectId(), new ObjectId()],
        twoFactorBackupCodes: [{ _id: new ObjectId(), code: 'h:v1:x', used: false }],
        cartData: { [new ObjectId().toHexString()]: { M: 1 } },
    });
    const b = userDoc({ email: 'b@example.test' });
    const { counts, issues } = await copyToMemory(usersArea, {
        users: [a, b],
        otps: [{ _id: new ObjectId(), target: 'b@example.test', channel: 'email', purpose: 'register', codeHash: 'h', sentAt: created, expiresAt: updated }],
        passwordresets: [{ _id: new ObjectId(), user: b._id, tokenHash: 'e'.repeat(64), expiresAt: updated }],
        tokenblacklists: [],
    });
    assert.deepEqual(issues, []);
    assert.deepEqual(counts, { users: 2, user_addresses: 1, user_wishlist: 2, user_backup_codes: 1, cart_items: 1, otps: 1, password_resets: 1 });
    assert.equal(Object.keys(counts)[0], 'users');
});
