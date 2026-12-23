import { and, asc, eq, gt, inArray, isNotNull, like, ne, notLike, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { affectedRows, withTransaction } from '../db/tx.js';
import { users, userBackupCodes } from '../db/schema/users.js';
import { products } from '../db/schema/products.js';
import { derivedProductColumns, saveProductSearchTerms } from '../db/productDerived.js';
import { encryptSecret, isEncrypted, hashBackupCode, isHashedCode, openSecret, hasPreviousKeys } from '../utils/secretBox.js';
import { normalizeBackupCode } from '../utils/totp.js';
import { SEARCH_VERSION } from '../utils/productSearch.js';
import { clearProductListCache } from '../services/productListCache.js';

/**
 * One-off data upgrades for records written by older versions. Each one is idempotent: it only
 * touches records that still need it, so running it on every start is cheap once the data is done.
 * They run in the background once the server has connected to the database (server.ts) and can also be
 * run by hand: `npm run backfill` (dist/scripts/runBackfills.js).
 *
 * Upgrades that only concerned MongoDB (index replacements, the removed seller role, legacy OTP, variant and
 * payment-id shapes) were dropped with the move to MySQL: the data copy (src/db/copy/) normalises or refuses
 * those records, and nothing writes them any more.
 */

const BATCH = 200;
const ENC_PREFIX = 'enc:v1:';
const HASH_PREFIX = 'h:v1:';

/** A stored secret that is set but not encrypted (columns are case-sensitive, so LIKE matches the prefix exactly). */
const plaintextSecret = (column: typeof users.twoFactorSecret | typeof users.twoFactorTempSecret): SQL =>
    and(ne(column, ''), notLike(column, `${ENC_PREFIX}%`)) as SQL;

/**
 * Encrypt 2FA secrets and hash backup codes that older versions stored in plaintext.
 * (Login already upgrades them lazily; this finishes the job for users who haven't logged in since.)
 * Returns the number of users upgraded.
 */
export const upgradeLegacyTwoFactor = async (): Promise<number> => {
    const upgraded = new Set<string>();

    // Secrets. Each field is matched on its current (plaintext) value, so a concurrent login that already
    // upgraded it is never overwritten
    const secretRows = await db
        .select({ _id: users._id, twoFactorSecret: users.twoFactorSecret, twoFactorTempSecret: users.twoFactorTempSecret })
        .from(users)
        .where(or(plaintextSecret(users.twoFactorSecret), plaintextSecret(users.twoFactorTempSecret)));
    for (const user of secretRows) {
        const set: Partial<Record<'twoFactorSecret' | 'twoFactorTempSecret', string>> = {};
        const filter: SQL[] = [eq(users._id, user._id)];
        for (const field of ['twoFactorSecret', 'twoFactorTempSecret'] as const) {
            const stored = user[field];
            if (!stored || isEncrypted(stored)) continue;
            set[field] = encryptSecret(stored);
            filter.push(eq(users[field], stored));
        }
        if (Object.keys(set).length === 0) continue;
        const res = await db.update(users).set(set).where(and(...filter));
        if (affectedRows(res) > 0) upgraded.add(user._id);
    }

    // Backup codes, one row each, matched on the plaintext value (a code used or replaced meanwhile is left alone)
    const codeRows = await db
        .select({ _id: userBackupCodes._id, userId: userBackupCodes.userId, code: userBackupCodes.code })
        .from(userBackupCodes)
        .where(and(isNotNull(userBackupCodes.code), ne(userBackupCodes.code, ''), notLike(userBackupCodes.code, `${HASH_PREFIX}%`)));
    for (const row of codeRows) {
        if (!row.code || isHashedCode(row.code)) continue;
        const res = await db
            .update(userBackupCodes)
            .set({ code: hashBackupCode(normalizeBackupCode(row.code)) })
            .where(and(eq(userBackupCodes._id, row._id), eq(userBackupCodes.code, row.code)));
        if (affectedRows(res) > 0) upgraded.add(row.userId);
    }
    return upgraded.size;
};

/**
 * Re-encrypt 2FA secrets that were encrypted with an older key (TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS, or
 * the key derived from JWT_TOKEN_SECRET before a dedicated key was set) with the current key. Login does
 * this too; this finishes the job so the old key can eventually be retired. Backup codes are one-way
 * hashes and are left alone: they keep working while the old key stays listed. Secrets no configured key
 * can open are logged and skipped. Returns the number of users updated.
 */
export const rekeyTwoFactorSecrets = async (): Promise<number> => {
    if (!hasPreviousKeys()) return 0;
    const encrypted = or(like(users.twoFactorSecret, `${ENC_PREFIX}%`), like(users.twoFactorTempSecret, `${ENC_PREFIX}%`));

    let updated = 0;
    let after = '';
    for (;;) {
        // Keyset batches by id, like the old cursor
        const batch = await db
            .select({ _id: users._id, twoFactorSecret: users.twoFactorSecret, twoFactorTempSecret: users.twoFactorTempSecret })
            .from(users)
            .where(and(encrypted, gt(users._id, after)))
            .orderBy(asc(users._id))
            .limit(BATCH);
        if (batch.length === 0) break;
        after = batch[batch.length - 1]._id;

        for (const user of batch) {
            const set: Partial<Record<'twoFactorSecret' | 'twoFactorTempSecret', string>> = {};
            // Matched on the current values, so a concurrent change is never overwritten
            const filter: SQL[] = [eq(users._id, user._id)];
            for (const field of ['twoFactorSecret', 'twoFactorTempSecret'] as const) {
                const stored = user[field];
                if (!isEncrypted(stored)) continue;
                try {
                    const { plain, stale } = openSecret(stored);
                    if (!stale) continue;
                    set[field] = encryptSecret(plain);
                    filter.push(eq(users[field], stored));
                } catch (err) {
                    console.error(`[backfill] can't decrypt ${field} of user ${user._id}:`, err instanceof Error ? err.message : err);
                }
            }
            if (Object.keys(set).length === 0) continue;
            const res = await db.update(users).set(set).where(and(...filter));
            updated += affectedRows(res);
        }
        if (batch.length < BATCH) break;
    }
    return updated;
};

/**
 * Fill in (or, after SEARCH_VERSION changes, recompute) the derived search columns and search terms of
 * products whose search_version is not the current one: until this runs, the admin's name / SKU search
 * can't find them. Each batch locks its rows (FOR UPDATE) and re-checks the version, so a concurrent edit,
 * which writes its own derived columns in its transaction, is never overwritten with stale values.
 * updatedAt is kept: this is not an edit. Returns products updated.
 */
export const upgradeProductSearchFields = async (): Promise<number> => {
    let updated = 0;
    let after = '';
    for (;;) {
        // Find candidates without locking anything (the common case: none), then lock only those rows
        const candidates = (
            await db
                .select({ _id: products._id })
                .from(products)
                .where(and(ne(products.searchVersion, SEARCH_VERSION), gt(products._id, after)))
                .orderBy(asc(products._id))
                .limit(BATCH)
        ).map((r) => r._id);
        if (candidates.length === 0) break;
        after = candidates[candidates.length - 1];

        updated += await withTransaction(async (tx) => {
            clearProductListCache();
            const rows = await tx
                .select({ _id: products._id, name: products.name, variants: products.variants })
                .from(products)
                .where(and(inArray(products._id, candidates), ne(products.searchVersion, SEARCH_VERSION)))
                .for('update');
            for (const row of rows) {
                await tx
                    .update(products)
                    .set({ ...derivedProductColumns(row.name, row.variants), updatedAt: sql`${products.updatedAt}` })
                    .where(eq(products._id, row._id));
                await saveProductSearchTerms(tx, row._id, row.name, row.variants);
            }
            return rows.length;
        });
        if (candidates.length < BATCH) break;
    }
    return updated;
};

/** Run every backfill; failures are logged and never stop the server. */
export const runBackfills = async (): Promise<void> => {
    const steps: [string, () => Promise<number>][] = [
        ['2FA secrets & backup codes', upgradeLegacyTwoFactor],
        ['2FA secrets re-encrypted with the current key', rekeyTwoFactorSecrets],
        ['product search fields (name & SKU search)', upgradeProductSearchFields]
    ];
    for (const [name, step] of steps) {
        try {
            const count = await step();
            if (count > 0) console.log(`[backfill] ${name}: upgraded ${count} record(s)`);
        } catch (err) {
            console.error(`[backfill] ${name} failed:`, err instanceof Error ? err.message : err);
        }
    }
};
