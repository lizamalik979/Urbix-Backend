/** The users copy area against a real database: rows round-trip and verify() passes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'bson';
import { asc, eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/tx.js';
import { IssueLog, memorySource, RowWriter, type SourceDocument } from '../../src/db/copy/framework.js';
import { usersArea } from '../../src/db/copy/users.js';
import { otps, passwordResets, tokenBlacklist, userAddresses, userBackupCodes, users, userWishlist } from '../../src/db/schema/users.js';
import { cartItems } from '../../src/db/schema/commerce.js';

const testDb = useTestDatabase();

const created = new Date('2025-03-04T05:06:07.089Z');
const updated = new Date('2025-06-07T08:09:10.123Z');
const expires = new Date('2030-01-01T00:00:00.456Z');

const shopperId = new ObjectId();
const legacyId = new ObjectId();
const addr1 = new ObjectId();
const addr2 = new ObjectId();
const code1 = new ObjectId();
const code2 = new ObjectId();
// Saved in this order; the hex order differs, so a copy that sorted them would fail
const wish = [new ObjectId('ffffffffffffffffffffff01'), new ObjectId('000000000000000000000002'), new ObjectId('888888888888888888888803')];
const cartProduct = new ObjectId().toHexString();

const collections: Record<string, SourceDocument[]> = {
    users: [
        {
            _id: shopperId, name: 'Shopper', email: 'Shopper@Example.TEST', emailVerified: true, password: '$2b$10$hash', role: 'user',
            phone: '9999999999', mobile: '+919876543210', pincode: '110001', whatsappOptIn: true, tokenVersion: 3,
            twoFactorEnabled: true, twoFactorSecret: 'enc:secret', twoFactorTempSecret: '', twoFactorLastStep: 58_000_123,
            cartData: { [cartProduct]: { M: 2, L: 1 }, [new ObjectId().toHexString()]: {} },
            wishlist: wish,
            addresses: [
                { _id: addr1, label: 'Work', firstName: 'A', lastName: 'B', phone: '1', street: 's', city: 'c', state: 'st', zipcode: '1', country: 'India', isDefault: false, createdAt: created, updatedAt: updated },
                { _id: addr2, label: 'Home', firstName: 'C', phone: '2', street: 's2', city: 'c2', state: 'st2', zipcode: '2', isDefault: true },
            ],
            twoFactorBackupCodes: [{ _id: code1, code: 'h:v1:a', used: true }, { _id: code2, code: 'h:v1:b', used: false }],
            createdAt: created, updatedAt: updated, __v: 2,
        },
        // An old account: no timestamps, empty email, admin
        { _id: legacyId, name: 'Old Admin', email: '', password: 'x', role: 'admin', cartData: {} },
    ],
    otps: [{ _id: new ObjectId(), target: 'a@example.test', channel: 'email', purpose: 'register', codeHash: 'h1', attempts: 2, sentAt: created, expiresAt: expires }],
    passwordresets: [{ _id: new ObjectId(), user: shopperId, tokenHash: 'a'.repeat(64), expiresAt: expires }],
    tokenblacklists: [{ _id: new ObjectId(), tokenHash: 'b'.repeat(64), expiresAt: expires, createdAt: created, updatedAt: updated }],
};

test('copy writes every row, verify passes and values round-trip', { skip: testDb.skip }, async () => {
    const source = memorySource(collections);
    const issues = new IssueLog();
    const counts = await withTransaction(async (tx) => {
        const writer = new RowWriter(tx, 2);
        await usersArea.copy({ source, writer, issues });
        await writer.flush();
        return writer.counts();
    });
    assert.deepEqual(issues.errors(), []);
    assert.deepEqual(counts, { users: 2, user_addresses: 2, user_wishlist: 3, user_backup_codes: 2, cart_items: 2, otps: 1, password_resets: 1, token_blacklist: 1 });

    const checks = await usersArea.verify({ source, exec: db });
    const failed = checks.filter((c) => String(c.expected) !== String(c.actual));
    assert.deepEqual(failed, []);
    assert.ok(checks.length >= 20);

    const [shopper] = await db.select().from(users).where(eq(users._id, shopperId.toHexString()));
    assert.equal(shopper.email, 'shopper@example.test');
    assert.equal(shopper.emailVerified, true);
    assert.equal(shopper.whatsappOptIn, true);
    assert.equal(shopper.twoFactorEnabled, true);
    assert.equal(shopper.twoFactorLastStep, 58_000_123);
    assert.equal(shopper.createdAt.toISOString(), created.toISOString());
    assert.equal(shopper.updatedAt.toISOString(), updated.toISOString());

    const [legacy] = await db.select().from(users).where(eq(users._id, legacyId.toHexString()));
    assert.equal(legacy.email, null);
    assert.equal(legacy.mobile, null);
    assert.equal(legacy.pincode, null);
    assert.equal(legacy.role, 'admin');
    assert.equal(legacy.createdAt.getTime(), legacyId.getTimestamp().getTime());

    const addresses = await db.select().from(userAddresses).orderBy(asc(userAddresses.position));
    assert.deepEqual(addresses.map((a) => [a._id, a.position, a.isDefault]), [[addr1.toHexString(), 0, false], [addr2.toHexString(), 1, true]]);
    assert.equal(addresses[0].createdAt?.toISOString(), created.toISOString());
    assert.equal(addresses[1].createdAt, null);

    const saved = await db.select().from(userWishlist).orderBy(asc(userWishlist.seq));
    assert.deepEqual(saved.map((w) => w.productId), wish.map((w) => w.toHexString()));

    const codes = await db.select().from(userBackupCodes).orderBy(asc(userBackupCodes.position));
    assert.deepEqual(codes.map((c) => [c._id, c.used]), [[code1.toHexString(), true], [code2.toHexString(), false]]);

    const cart = await db.select().from(cartItems).orderBy(asc(cartItems.seq));
    assert.deepEqual(cart.map((c) => [c.productId, c.label, c.quantity]), [[cartProduct, 'M', 2], [cartProduct, 'L', 1]]);

    const [otp] = await db.select().from(otps);
    assert.equal(otp.expiresAt.toISOString(), expires.toISOString());
    const [reset] = await db.select().from(passwordResets);
    assert.equal(reset.userId, shopperId.toHexString());
    const [token] = await db.select().from(tokenBlacklist);
    assert.equal(token.createdAt.toISOString(), created.toISOString());

    // A broken transform shows up in verify: change the copied data behind its back
    await db.update(cartItems).set({ quantity: 5 }).where(eq(cartItems.label, 'M'));
    const after = await usersArea.verify({ source, exec: db });
    assert.deepEqual(after.filter((c) => String(c.expected) !== String(c.actual)).map((c) => c.name), ['cart_items: units']);
});
