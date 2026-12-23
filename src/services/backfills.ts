import { User } from '../models/user.model.js';
import { Product } from '../models/product.model.js';
import { Otp } from '../models/otp.model.js';
import { WebhookEvent } from '../models/webhookEvent.model.js';
import { Order } from '../models/order.model.js';
import { Payment } from '../models/payment.model.js';
import { encryptSecret, isEncrypted, hashBackupCode, isHashedCode, openSecret, hasPreviousKeys } from '../utils/secretBox.js';
import { normalizeBackupCode } from '../utils/totp.js';
import { productSearchFields, SEARCH_VERSION } from '../utils/productSearch.js';

/**
 * One-off data upgrades for records written by older versions. Each one is idempotent: it only
 * touches records that still need it, so running it on every start is cheap once the data is done.
 * They run in the background when the server connects to MongoDB (server.ts) and can also be run
 * by hand: `npm run backfill` (dist/scripts/runBackfills.js).
 */

const NOT_ENCRYPTED = { $nin: ['', null], $not: /^enc:v1:/ };

/**
 * Encrypt 2FA secrets and hash backup codes that older versions stored in plaintext.
 * (Login already upgrades them lazily; this finishes the job for users who haven't logged in since.)
 */
export const upgradeLegacyTwoFactor = async (): Promise<number> => {
    const users = await User.find({
        $or: [
            { twoFactorSecret: NOT_ENCRYPTED },
            { twoFactorTempSecret: NOT_ENCRYPTED },
            { twoFactorBackupCodes: { $elemMatch: { code: { $not: /^h:v1:/ } } } }
        ]
    }).select('twoFactorSecret twoFactorTempSecret twoFactorBackupCodes');

    let upgraded = 0;
    for (const user of users) {
        const set: Record<string, unknown> = {};
        // Each field is matched on its current (plaintext) value, so a concurrent login that already
        // upgraded it is never overwritten
        const filter: Record<string, unknown> = { _id: user._id };
        if (user.twoFactorSecret && !isEncrypted(user.twoFactorSecret)) {
            set.twoFactorSecret = encryptSecret(user.twoFactorSecret);
            filter.twoFactorSecret = user.twoFactorSecret;
        }
        if (user.twoFactorTempSecret && !isEncrypted(user.twoFactorTempSecret)) {
            set.twoFactorTempSecret = encryptSecret(user.twoFactorTempSecret);
            filter.twoFactorTempSecret = user.twoFactorTempSecret;
        }
        const codes = user.twoFactorBackupCodes || [];
        if (codes.some((c) => c.code && !isHashedCode(c.code))) {
            set.twoFactorBackupCodes = codes.map((c) => ({
                code: !c.code || isHashedCode(c.code) ? c.code : hashBackupCode(normalizeBackupCode(c.code)),
                used: Boolean(c.used)
            }));
            filter.twoFactorBackupCodes = { $elemMatch: { code: { $not: /^h:v1:/ } } };
        }
        if (Object.keys(set).length === 0) continue;
        const res = await User.updateOne(filter, { $set: set });
        upgraded += res.modifiedCount;
    }
    return upgraded;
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
    const cursor = User.find({
        $or: [{ twoFactorSecret: /^enc:v1:/ }, { twoFactorTempSecret: /^enc:v1:/ }]
    }).select('twoFactorSecret twoFactorTempSecret').cursor();

    let updated = 0;
    for await (const user of cursor) {
        const set: Record<string, string> = {};
        // Matched on the current values, so a concurrent change is never overwritten
        const filter: Record<string, unknown> = { _id: user._id };
        for (const field of ['twoFactorSecret', 'twoFactorTempSecret'] as const) {
            const stored = user[field];
            if (!isEncrypted(stored)) continue;
            try {
                const { plain, stale } = openSecret(stored);
                if (!stale) continue;
                set[field] = encryptSecret(plain);
                filter[field] = stored;
            } catch (err) {
                console.error(`[backfill] can't decrypt ${field} of user ${String(user._id)}:`, err instanceof Error ? err.message : err);
            }
        }
        if (Object.keys(set).length === 0) continue;
        const res = await User.updateOne(filter, { $set: set });
        updated += res.modifiedCount;
    }
    return updated;
};

/**
 * The marketplace 'seller' role was removed: the schema only allows USER_ROLES ('user', 'admin'), so a
 * stored 'seller' fails validation on every save (password reset, 2FA, profile) and is refused at
 * checkout. Sellers become ordinary shoppers. tokenVersion is bumped, as on any role change, so their
 * open sessions are signed out. Runs on the raw collection because the model would reject the old value.
 * Returns the number of accounts changed.
 */
export const upgradeRemovedRoles = async (): Promise<number> => {
    const res = await User.collection.updateMany(
        { role: 'seller' },
        { $set: { role: 'user' }, $inc: { tokenVersion: 1 } }
    );
    return res.modifiedCount;
};

/**
 * Older databases have a plain unique index on users.email, which treats every account without an
 * email (mobile OTP sign-ups) as a duplicate of the others. Swap it for the partial index declared in
 * models/user.model.ts, and create the mobile index. Returns 1 when the email index was replaced.
 */
export const upgradeUserIndexes = async (): Promise<number> => {
    const indexes = await User.collection.indexes();
    const legacy = indexes.find((ix) => ix.name === 'email_1' && !ix.partialFilterExpression);
    if (legacy) {
        await User.collection.dropIndex('email_1');
    }
    await User.createIndexes();
    return legacy ? 1 : 0;
};

/**
 * Older versions keyed pending codes on `mobile` with a unique (mobile, purpose) index. That index treats
 * every email code (no `mobile`) as a duplicate of the others, so drop it. Codes still stored the old way
 * (no `target`) are removed: they last at most 5 minutes and the user can request a new one.
 * Returns the number of legacy codes removed plus 1 when the old index was dropped.
 */
export const upgradeOtpIndexes = async (): Promise<number> => {
    const indexes = await Otp.collection.indexes().catch((err: { code?: number }) => {
        // NamespaceNotFound: no code was ever sent, so there is nothing to upgrade
        if (err.code === 26) return [];
        throw err;
    });
    const removed = await Otp.deleteMany({ target: { $exists: false } });
    const legacy = indexes.some((ix) => ix.name === 'mobile_1_purpose_1');
    if (legacy) {
        await Otp.collection.dropIndex('mobile_1_purpose_1');
    }
    await Otp.createIndexes();
    return removed.deletedCount + (legacy ? 1 : 0);
};

interface StoredVariant {
    label?: string;
    title?: string;
    status?: string;
    isDefault?: boolean;
    images?: string[];
    [key: string]: unknown;
}

/**
 * Variants saved before they became full records only have options, label, sku, price, stock and images.
 * Give them a status (active), a default (the first), positions, a title (their label) and, when no photo was
 * picked, the product cover, which is what the storefront showed for them anyway. Returns products upgraded.
 */
export const upgradeLegacyVariants = async (): Promise<number> => {
    const products = await Product.collection
        .find({ 'variants.0': { $exists: true }, 'variants.status': { $exists: false } }, { projection: { variants: 1, image: 1 } })
        .toArray();
    let upgraded = 0;
    for (const doc of products) {
        const stored = (doc.variants || []) as StoredVariant[];
        const cover = Array.isArray(doc.image) && typeof doc.image[0] === 'string' ? doc.image[0] : undefined;
        const hasDefault = stored.some((v) => v.isDefault === true);
        const variants = stored.map((v, i) => ({
            ...v,
            status: v.status || 'active',
            isDefault: hasDefault ? v.isDefault === true : i === 0,
            position: i,
            title: v.title || v.label || '',
            images: Array.isArray(v.images) && v.images.length > 0 ? v.images : cover ? [cover] : []
        }));
        // Matched on the old list, so a concurrent edit is never overwritten
        const res = await Product.collection.updateOne({ _id: doc._id, variants: stored }, { $set: { variants } });
        upgraded += res.modifiedCount;
    }
    return upgraded;
};

/**
 * Fill in (or, after SEARCH_VERSION changes, recompute) the catalogue search fields: products saved before they
 * existed can't be found by the admin's name / SKU search until this runs. Written on the raw collection so
 * updatedAt doesn't move, and matched on updatedAt so a concurrent edit (which sets its own fields) wins.
 * Returns products updated.
 */
export const upgradeProductSearchFields = async (): Promise<number> => {
    const cursor = Product.collection
        .find({ 'search.v': { $ne: SEARCH_VERSION } }, { projection: { name: 1, 'variants.sku': 1, updatedAt: 1 } })
        .batchSize(500);
    let updated = 0;
    let batch: Parameters<typeof Product.collection.bulkWrite>[0][number][] = [];
    const flush = async () => {
        if (batch.length === 0) return;
        const res = await Product.collection.bulkWrite(batch, { ordered: false });
        updated += res.modifiedCount;
        batch = [];
    };
    for await (const doc of cursor) {
        batch.push({
            updateOne: {
                filter: { _id: doc._id, updatedAt: doc.updatedAt },
                update: { $set: { search: productSearchFields(doc.name, doc.variants) } }
            }
        });
        if (batch.length >= 500) await flush();
    }
    await flush();
    await Product.createIndexes();
    return updated;
};

/**
 * Webhook events used to expire after 30 days through a TTL index on receivedAt. They are now the
 * permanent audit log, and MongoDB keeps a TTL index even after it leaves the schema, so drop it.
 * Returns 1 when the index was dropped.
 */
export const upgradeWebhookEventIndexes = async (): Promise<number> => {
    const indexes = await WebhookEvent.collection.indexes().catch((err: { code?: number }) => {
        if (err?.code === 26) return []; // collection doesn't exist yet
        throw err;
    });
    const ttl = indexes.filter((ix) => typeof ix.expireAfterSeconds === 'number' && ix.name);
    for (const ix of ttl) await WebhookEvent.collection.dropIndex(ix.name as string);
    await WebhookEvent.createIndexes();
    return ttl.length;
};

/**
 * Razorpay-only checkout: orders no longer get a generated ORD-… number, and payments are identified
 * only by Razorpay's ids.
 *  - Drop the old unique index on orders.orderNumber: it treats every new order (no orderNumber) as a
 *    duplicate of the others, so it must go before the second new order is saved.
 *  - Payments: copy the Razorpay order id from transactionId and the payment id from gatewayPaymentId
 *    into razorpayOrderId / razorpayPaymentId. Made-up ids (COD-…, INIT-…, Stripe pi_…) are not copied.
 *  - Orders: copy the Razorpay order id from their payment record.
 * Returns the number of records changed plus 1 when the index was dropped.
 */
export const upgradeRazorpayIdentifiers = async (): Promise<number> => {
    let changed = 0;
    const orderIndexes = await Order.collection.indexes().catch((err: { code?: number }) => {
        if (err?.code === 26) return [];
        throw err;
    });
    if (orderIndexes.some((ix) => ix.name === 'orderNumber_1' && ix.unique)) {
        await Order.collection.dropIndex('orderNumber_1');
        changed += 1;
    }

    // Native driver: update pipelines copy one field into another atomically
    const orderIds = await Payment.collection.updateMany(
        { razorpayOrderId: { $exists: false }, transactionId: /^order_/ },
        [{ $set: { razorpayOrderId: '$transactionId' } }]
    );
    const paymentIds = await Payment.collection.updateMany(
        { razorpayPaymentId: { $in: [null] }, gatewayPaymentId: /^pay_/ },
        [{ $set: { razorpayPaymentId: '$gatewayPaymentId' } }]
    );
    changed += orderIds.modifiedCount + paymentIds.modifiedCount;

    const pending = Payment.find({ razorpayOrderId: /^order_/ }).select('orderId razorpayOrderId').lean().cursor();
    for await (const p of pending) {
        const res = await Order.updateOne(
            { _id: p.orderId, razorpayOrderId: { $exists: false } },
            { $set: { razorpayOrderId: p.razorpayOrderId } }
        );
        changed += res.modifiedCount;
    }

    await Order.createIndexes();
    await Payment.createIndexes();
    return changed;
};

/** Run every backfill; failures are logged and never stop the server. */
export const runBackfills = async (): Promise<void> => {
    const steps: [string, () => Promise<number>][] = [
        // First: new orders can't be saved while the old unique orderNumber index exists
        ['Razorpay order/payment ids (drop generated order numbers)', upgradeRazorpayIdentifiers],
        // Early: until it runs, former sellers can't save their account or check out
        ['removed seller role → user', upgradeRemovedRoles],
        ['user email/mobile indexes', upgradeUserIndexes],
        ['OTP codes keyed by number or email', upgradeOtpIndexes],
        ['2FA secrets & backup codes', upgradeLegacyTwoFactor],
        ['2FA secrets re-encrypted with the current key', rekeyTwoFactorSecrets],
        ['product variants to full records', upgradeLegacyVariants],
        // After the variants upgrade, so SKUs come from the final records
        ['product search fields (name & SKU search)', upgradeProductSearchFields],
        ['webhook audit log kept permanently (drop TTL index)', upgradeWebhookEventIndexes]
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
