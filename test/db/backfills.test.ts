/**
 * Startup backfills on MySQL: plaintext 2FA secrets / backup codes, secrets under an older key, and product
 * search columns after a SEARCH_VERSION change. Each must do its work once and nothing on the next run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq, sql } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { users, userBackupCodes } from '../../src/db/schema/users.js';
import { products, productSearchTerms } from '../../src/db/schema/products.js';
import { rekeyTwoFactorSecrets, runBackfills, upgradeLegacyTwoFactor, upgradeProductSearchFields } from '../../src/services/backfills.js';
import { encryptSecret, hashBackupCode, isEncrypted, openSecret } from '../../src/utils/secretBox.js';
import { normalizeBackupCode } from '../../src/utils/totp.js';
import { productSearchFields, SEARCH_VERSION } from '../../src/utils/productSearch.js';

process.env.JWT_TOKEN_SECRET ||= 'test-jwt-secret';
delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
delete process.env.TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS;

const testDb = useTestDatabase();
const opts = { skip: testDb.skip };

const addUser = async (values: Partial<typeof users.$inferInsert> = {}) => {
    const _id = newId();
    await db.insert(users).values({ _id, name: 'Test', email: `${_id}@example.com`, ...values });
    return _id;
};
const userRow = async (id: string) => (await db.select().from(users).where(eq(users._id, id)))[0];
const codesOf = async (id: string) =>
    db.select().from(userBackupCodes).where(eq(userBackupCodes.userId, id)).orderBy(asc(userBackupCodes.position));

test('plaintext 2FA secrets are encrypted and plaintext backup codes hashed, once', opts, async () => {
    await testDb.truncate('user_backup_codes', 'users');
    const old = new Date('2025-01-01T00:00:00Z');
    const plain = await addUser({ twoFactorEnabled: true, twoFactorSecret: 'JBSWY3DPEHPK3PXP', twoFactorTempSecret: 'KRSXG5CTMVRXEZLU', updatedAt: old });
    const done = await addUser({ twoFactorEnabled: true, twoFactorSecret: encryptSecret('ALREADYENCRYPTED'), updatedAt: old });
    const hashed = hashBackupCode('HASHED01');
    await db.insert(userBackupCodes).values([
        { _id: newId(), userId: plain, position: 0, code: 'abcd-1234', used: false },
        { _id: newId(), userId: plain, position: 1, code: hashed, used: true },
        { _id: newId(), userId: plain, position: 2, code: null, used: false },
        // Only a code left to hash: the user counts once
        { _id: newId(), userId: done, position: 0, code: 'zzzz 9999', used: true },
    ]);
    const doneBefore = await userRow(done);

    assert.equal(await upgradeLegacyTwoFactor(), 2);

    const after = await userRow(plain);
    assert.ok(isEncrypted(after.twoFactorSecret) && isEncrypted(after.twoFactorTempSecret));
    assert.deepEqual(openSecret(after.twoFactorSecret), { plain: 'JBSWY3DPEHPK3PXP', stale: false });
    assert.equal(openSecret(after.twoFactorTempSecret).plain, 'KRSXG5CTMVRXEZLU');
    assert.ok(after.updatedAt > old, 'an upgrade is a change of the account (updatedAt moves, as with updateOne)');
    assert.deepEqual((await codesOf(plain)).map((c) => [c.code, c.used]), [
        [hashBackupCode(normalizeBackupCode('abcd-1234')), false],
        [hashed, true],
        [null, false],
    ]);
    assert.deepEqual((await codesOf(done)).map((c) => [c.code, c.used]), [[hashBackupCode('ZZZZ9999'), true]]);
    assert.equal((await userRow(done)).twoFactorSecret, doneBefore.twoFactorSecret, 'an encrypted secret is left alone');

    assert.equal(await upgradeLegacyTwoFactor(), 0, 'nothing left to do');
});

test('concurrent runs upgrade each secret once, and the result still opens', opts, async () => {
    await testDb.truncate('user_backup_codes', 'users');
    const ids = await Promise.all(Array.from({ length: 10 }, (_, i) => addUser({ twoFactorSecret: `SECRET${i}AAAAAAAA` })));
    const counts = await Promise.all([upgradeLegacyTwoFactor(), upgradeLegacyTwoFactor(), upgradeLegacyTwoFactor()]);
    assert.equal(counts.reduce((a, b) => a + b, 0), 10, 'every account upgraded by exactly one run');
    for (const [i, id] of ids.entries()) assert.equal(openSecret((await userRow(id)).twoFactorSecret).plain, `SECRET${i}AAAAAAAA`);
});

test('secrets encrypted with an older key are re-encrypted with the current one', opts, async () => {
    await testDb.truncate('user_backup_codes', 'users');
    // Written while only the key derived from JWT_TOKEN_SECRET existed
    const legacy = await addUser({ twoFactorSecret: encryptSecret('OLDKEYSECRET'), twoFactorTempSecret: encryptSecret('OLDKEYTEMP') });
    const unreadable = await addUser({ twoFactorSecret: 'enc:v1:AAAA.BBBB.CCCC' });

    assert.equal(await rekeyTwoFactorSecrets(), 0, 'with a single key there is nothing to re-key');

    process.env.TWO_FACTOR_ENCRYPTION_KEY = 'a-dedicated-key-for-tests';
    try {
        const current = await addUser({ twoFactorSecret: encryptSecret('CURRENTKEY') });
        const currentBefore = (await userRow(current)).twoFactorSecret;
        const errors: unknown[] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void errors.push(args);
        let count: number;
        try {
            count = await rekeyTwoFactorSecrets();
        } finally {
            console.error = original;
        }
        assert.equal(count, 1);
        assert.equal(errors.length, 1, 'the unreadable secret is logged and skipped');

        const row = await userRow(legacy);
        assert.deepEqual(openSecret(row.twoFactorSecret), { plain: 'OLDKEYSECRET', stale: false });
        assert.deepEqual(openSecret(row.twoFactorTempSecret), { plain: 'OLDKEYTEMP', stale: false });
        assert.equal((await userRow(current)).twoFactorSecret, currentBefore);
        assert.equal((await userRow(unreadable)).twoFactorSecret, 'enc:v1:AAAA.BBBB.CCCC');

        console.error = () => undefined;
        try {
            assert.equal(await rekeyTwoFactorSecrets(), 0, 'nothing left to do');
        } finally {
            console.error = original;
        }
    } finally {
        delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    }
});

const addProduct = async (values: Partial<typeof products.$inferInsert> = {}) => {
    const _id = newId();
    await db.insert(products).values({ _id, name: 'Masala Chai Premium', price: 120, image: [], category: 'Tea', date: Date.now(), ...values });
    return _id;
};

test('products with an old search version get their search columns and terms; updatedAt is kept', opts, async () => {
    await testDb.truncate('product_search_terms', 'products');
    const updatedAt = new Date('2025-06-01T10:20:30.456Z');
    const variants = [
        { label: '250 g', sku: 'chai-250', status: 'active', discountPercent: 15 },
        { label: '1 kg', sku: 'CHAI-1KG', status: 'hidden', discountPercent: 40 },
    ] as unknown as (typeof products.$inferInsert)['variants'];
    const stale = await addProduct({ variants, searchVersion: SEARCH_VERSION - 1, searchName: 'outdated', updatedAt });
    const never = await addProduct({ name: 'Ginger Biscuits', searchVersion: 0, updatedAt });
    // Already current: must not be rewritten (its stored values prove it)
    const current = await addProduct({ name: 'Current Product', searchVersion: SEARCH_VERSION, searchName: 'kept as is', updatedAt });

    assert.equal(await upgradeProductSearchFields(), 2);

    const fields = productSearchFields('Masala Chai Premium', variants);
    const [row] = await db.select().from(products).where(eq(products._id, stale));
    assert.equal(row.searchVersion, SEARCH_VERSION);
    assert.equal(row.searchName, fields.name);
    assert.equal(row.searchSkuText, fields.skuText);
    assert.equal(row.maxActiveVariantDiscount, 15);
    assert.equal(row.updatedAt.toISOString(), updatedAt.toISOString());
    const terms = await db.select().from(productSearchTerms).where(eq(productSearchTerms.productId, stale));
    assert.deepEqual(
        terms.map((t) => `${t.kind}:${t.value}`).sort(),
        [...fields.tokens.map((t) => `token:${t}`), ...fields.skus.map((s) => `sku:${s}`)].sort(),
    );
    assert.equal((await db.select().from(products).where(eq(products._id, never)))[0].searchVersion, SEARCH_VERSION);
    assert.equal((await db.select().from(products).where(eq(products._id, current)))[0].searchName, 'kept as is');

    assert.equal(await upgradeProductSearchFields(), 0, 'nothing left to do');
});

test('many stale products are done in batches, each once when two instances start together', opts, async () => {
    await testDb.truncate('product_search_terms', 'products');
    await db.insert(products).values(
        Array.from({ length: 450 }, (_, i) => ({ _id: newId(), name: `Bulk Item ${i}`, price: 10, image: [], category: 'Bulk', date: i })),
    );
    const [a, b] = await Promise.all([upgradeProductSearchFields(), upgradeProductSearchFields()]);
    assert.equal(a + b, 450);
    const [terms] = await db.select({ n: sql<number>`COUNT(*)` }).from(productSearchTerms);
    assert.equal(Number(terms.n), 450 * 3, 'tokens "bulk", "item", "<n>" once per product');
    const left = await db.select({ _id: products._id }).from(products).where(eq(products.searchVersion, 0));
    assert.equal(left.length, 0);
});

test('runBackfills runs every step and never throws', opts, async () => {
    await testDb.truncate('user_backup_codes', 'users', 'product_search_terms', 'products');
    const id = await addUser({ twoFactorSecret: 'PLAINSECRET' });
    const product = await addProduct({ searchVersion: 0 });
    const logs: unknown[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => void logs.push(args.join(' '));
    try {
        await runBackfills();
    } finally {
        console.log = original;
    }
    assert.ok(isEncrypted((await userRow(id)).twoFactorSecret));
    assert.equal((await db.select().from(products).where(eq(products._id, product)))[0].searchVersion, SEARCH_VERSION);
    assert.deepEqual(logs, [
        '[backfill] 2FA secrets & backup codes: upgraded 1 record(s)',
        '[backfill] product search fields (name & SKU search): upgraded 1 record(s)',
    ]);
});
