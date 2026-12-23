/**
 * The database side of the dummy activity (utils/dummyActivity.ts): read the products it orders from, write
 * the generated shoppers, orders, payments and reviews with direct inserts, find and remove them again, and
 * recalculate the ratings of the products their reviews touched. Used by scripts/seedDummyActivity.ts.
 *
 * Dummy rows are identified as before: shoppers by their @dummy.urbix.test email, orders by a dummy shopper or
 * a DMY- order number, payments by a dummy shopper or order, reviews by a dummy shopper. Stock is never touched.
 */
import { asc, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { affectedRows, type Executor } from '../db/tx.js';
import { users, userAddresses, userWishlist } from '../db/schema/users.js';
import { orders, orderItems, payments } from '../db/schema/commerce.js';
import { reviews } from '../db/schema/catalog.js';
import { products, type ProductVariant } from '../db/schema/products.js';
import { DUMMY_EMAIL_DOMAIN, type DummyActivity, type SourceProduct } from '../utils/dummyActivity.js';

/** Order numbers of dummy orders start with this (compared case-sensitively, like the old /^DMY-/). */
export const DUMMY_ORDER_PREFIX = 'DMY-';

/** Rows per multi-row INSERT (well under MySQL's 65,535 placeholders per statement). */
const CHUNK = 500;

const chunks = <T>(list: readonly T[], size = CHUNK): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
};

const rowsOf = <T>(result: unknown): T[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result) as T[];

// ---- What counts as dummy (SQL conditions) ----

const dummyUserIds = sql`SELECT id FROM users WHERE email LIKE ${`%@${DUMMY_EMAIL_DOMAIN}`}`;
const isDummyOrder: SQL = sql`(user_id IN (${dummyUserIds}) OR order_number LIKE ${`${DUMMY_ORDER_PREFIX}%`} COLLATE utf8mb4_bin)`;
const dummyOrderIds = sql`SELECT id FROM orders WHERE ${isDummyOrder}`;
const isDummyPayment: SQL = sql`(user_id IN (${dummyUserIds}) OR order_id IN (${dummyOrderIds}))`;
const isDummyReview: SQL = sql`user_id IN (${dummyUserIds})`;

const count = async (exec: Executor, from: SQL): Promise<number> =>
    Number(rowsOf<{ n: number }>(await exec.execute(sql`SELECT COUNT(*) AS n FROM ${from}`))[0]?.n ?? 0);

export interface DummyActivityCounts {
    users: number;
    orders: number;
    payments: number;
    reviews: number;
}

/** True when any dummy shopper exists. */
export const hasDummyUsers = async (exec: Executor = db): Promise<boolean> =>
    rowsOf(await exec.execute(sql`SELECT 1 FROM users WHERE email LIKE ${`%@${DUMMY_EMAIL_DOMAIN}`} LIMIT 1`)).length > 0;

/** How many dummy rows of each kind exist. */
export const countDummyActivity = async (exec: Executor = db): Promise<DummyActivityCounts> => ({
    users: await count(exec, sql`users WHERE email LIKE ${`%@${DUMMY_EMAIL_DOMAIN}`}`),
    orders: await count(exec, sql`orders WHERE ${isDummyOrder}`),
    payments: await count(exec, sql`payments WHERE ${isDummyPayment}`),
    reviews: await count(exec, sql`reviews WHERE ${isDummyReview}`),
});

/**
 * Sets rating_count and rating_average (rounded to one decimal, as Math.round(avg * 10) / 10 did) of these
 * products from their approved reviews, in SQL, like Review.calculateProductRating did one product at a time.
 * Returns the number of distinct products recalculated.
 */
export const recalculateProductRatings = async (exec: Executor, productIds: Iterable<string>): Promise<number> => {
    const ids = [...new Set(productIds)];
    for (const part of chunks(ids)) {
        const list = sql.join(part.map((id) => sql`${id}`), sql`, `);
        await exec.execute(sql`
            UPDATE products p
            LEFT JOIN (
                SELECT product_id, COUNT(*) AS n, AVG(rating) AS avg_rating
                FROM reviews
                WHERE product_id IN (${list}) AND (status = 'approved' OR is_approved = 1)
                GROUP BY product_id
            ) s ON s.product_id = p.id
            SET p.rating_count = COALESCE(s.n, 0),
                p.rating_average = COALESCE(FLOOR(s.avg_rating * 10 + 0.5) / 10, 0),
                p.updated_at = UTC_TIMESTAMP(3)
            WHERE p.id IN (${list})`);
    }
    return ids.length;
};

/**
 * Deletes every dummy review, payment, order (its lines go with it) and shopper (their addresses, wishlist,
 * backup codes and cart go with them), then recalculates the ratings of the products the reviews were about.
 * Reviews go first so the recalculation no longer counts them. Run it in a transaction.
 */
export const removeDummyActivity = async (exec: Executor): Promise<DummyActivityCounts & { ratedProducts: number }> => {
    const reviewed = rowsOf<{ product_id: string }>(
        await exec.execute(sql`SELECT DISTINCT product_id FROM reviews WHERE ${isDummyReview}`),
    ).map((r) => r.product_id);

    const removedReviews = affectedRows(await exec.execute(sql`DELETE FROM reviews WHERE ${isDummyReview}`));
    const removedPayments = affectedRows(await exec.execute(sql`DELETE FROM payments WHERE ${isDummyPayment}`));
    const removedOrders = affectedRows(await exec.execute(sql`DELETE FROM orders WHERE ${isDummyOrder}`));
    const removedUsers = affectedRows(await exec.execute(sql`DELETE FROM users WHERE email LIKE ${`%@${DUMMY_EMAIL_DOMAIN}`}`));
    const ratedProducts = await recalculateProductRatings(exec, reviewed);
    return { users: removedUsers, orders: removedOrders, payments: removedPayments, reviews: removedReviews, ratedProducts };
};

/**
 * What can actually be bought, as the generator wants it: products with a price, with only their active
 * variants that have a price (a product whose variants are all unbuyable is left out). In id order, so a seed
 * always gives the same activity over the same catalogue.
 */
export const loadSourceProducts = async (exec: Executor = db): Promise<SourceProduct[]> => {
    const out: SourceProduct[] = [];
    let after = '';
    for (;;) {
        const rows = await exec
            .select({ _id: products._id, name: products.name, category: products.category, image: products.image, price: products.price, variants: products.variants })
            .from(products)
            .where(sql`${products.price} > 0 AND ${products._id} > ${after}`)
            .orderBy(asc(products._id))
            .limit(1000);
        for (const p of rows) {
            const stored = (p.variants || []) as Partial<ProductVariant>[];
            const variants = stored
                .filter((v) => v.status === 'active' && typeof v.price === 'number' && v.price > 0)
                .map((v) => ({ label: v.label || '', price: v.price as number }));
            if (stored.length && variants.length === 0) continue;
            out.push({ _id: p._id, name: p.name, category: p.category, image: p.image, price: p.price, variants });
        }
        if (rows.length < 1000) break;
        after = rows[rows.length - 1]._id;
    }
    return out;
};

/**
 * Inserts the generated activity as it is (its createdAt / updatedAt included), then recalculates the ratings
 * of the reviewed products. Stock isn't touched: the orders are history, not checkouts. Run it in a
 * transaction, so a row the tables refuse writes nothing. Returns the number of products recalculated.
 */
export const insertDummyActivity = async (exec: Executor, activity: DummyActivity, passwordHash: string): Promise<number> => {
    const userRows: (typeof users.$inferInsert)[] = activity.users.map((u) => ({
        _id: u._id,
        name: u.name,
        email: u.email,
        emailVerified: u.emailVerified,
        password: passwordHash,
        role: u.role,
        phone: u.phone,
        mobile: null,
        pincode: u.pincode,
        whatsappOptIn: u.whatsappOptIn,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
    }));
    const addressRows: (typeof userAddresses.$inferInsert)[] = activity.users.flatMap((u) =>
        u.addresses.map((a, position) => ({
            _id: a._id,
            userId: u._id,
            position,
            label: a.label,
            firstName: a.firstName,
            lastName: a.lastName,
            phone: a.phone,
            street: a.street,
            city: a.city,
            state: a.state,
            zipcode: a.zipcode,
            country: a.country,
            isDefault: a.isDefault,
            createdAt: a.createdAt,
            updatedAt: a.updatedAt,
        })),
    );
    const wishlistRows: (typeof userWishlist.$inferInsert)[] = activity.users.flatMap((u) =>
        u.wishlist.map((productId) => ({ userId: u._id, productId })),
    );
    const orderRows: (typeof orders.$inferInsert)[] = activity.orders.map((o) => ({
        _id: o._id,
        userId: o.userId,
        razorpayOrderId: null,
        orderNumber: o.orderNumber,
        subTotal: o.subTotal,
        taxAmount: o.taxAmount,
        shippingCost: o.shippingCost,
        discountAmount: o.discountAmount,
        grandTotal: o.grandTotal,
        shipFirstName: o.shippingAddress.firstName,
        shipLastName: o.shippingAddress.lastName,
        shipEmail: o.shippingAddress.email,
        shipPhone: o.shippingAddress.phone,
        shipStreet: o.shippingAddress.street,
        shipCity: o.shippingAddress.city,
        shipState: o.shippingAddress.state,
        shipZipcode: o.shippingAddress.zipcode,
        shipCountry: o.shippingAddress.country,
        fulfillmentStatus: o.fulfillmentStatus,
        paymentStatus: o.paymentStatus,
        coupon: o.coupon,
        idempotencyKey: null,
        notes: o.notes,
        keepCart: o.keepCart,
        stockReleased: o.stockReleased,
        reservationExpiresAt: o.reservationExpiresAt,
        cancelledBy: o.cancelledBy,
        requiresRefund: o.requiresRefund,
        deliveredAt: o.deliveredAt,
        cancelledAt: o.cancelledAt,
        cancellationReason: o.cancellationReason,
        createdAt: o.createdAt,
        updatedAt: o.updatedAt,
    }));
    const itemRows: (typeof orderItems.$inferInsert)[] = activity.orders.flatMap((o) =>
        o.items.map((i, position) => ({
            _id: i._id,
            orderId: o._id,
            position,
            productId: i.productId,
            variantId: i.variantId,
            quantity: i.quantity,
            priceAtTimeOfPurchase: i.priceAtTimeOfPurchase,
            name: i.name,
            category: i.category,
            size: i.size,
            image: i.image,
        })),
    );
    const paymentRows: (typeof payments.$inferInsert)[] = activity.payments.map((p) => ({
        _id: p._id,
        orderId: p.orderId,
        userId: p.userId,
        razorpayOrderId: null,
        razorpayPaymentId: null,
        paymentProvider: p.paymentProvider,
        paymentMethod: p.paymentMethod,
        amount: p.amount,
        amountPaise: p.amountPaise,
        currency: p.currency,
        status: p.status,
        failedAttempts: p.failedAttempts,
        succeededOnAttempt: p.succeededOnAttempt,
        refundedPaise: p.refundedPaise ?? null,
        errorMessage: p.errorMessage,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
    }));
    const reviewRows: (typeof reviews.$inferInsert)[] = activity.reviews.map((r) => ({
        _id: r._id,
        productId: r.productId,
        userId: r.userId,
        userName: r.userName,
        rating: r.rating,
        title: r.title,
        comment: r.comment,
        verifiedPurchase: r.verifiedPurchase,
        status: r.status,
        isApproved: r.isApproved,
        approvedByEmail: r.approvedByEmail,
        approvedAt: r.approvedAt ?? null,
        rejectionReason: r.rejectionReason,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
    }));

    // Parents before children (the child tables have foreign keys)
    for (const part of chunks(userRows)) await exec.insert(users).values(part);
    for (const part of chunks(addressRows)) await exec.insert(userAddresses).values(part);
    for (const part of chunks(wishlistRows)) await exec.insert(userWishlist).values(part);
    for (const part of chunks(orderRows)) await exec.insert(orders).values(part);
    for (const part of chunks(itemRows)) await exec.insert(orderItems).values(part);
    for (const part of chunks(paymentRows)) await exec.insert(payments).values(part);
    for (const part of chunks(reviewRows)) await exec.insert(reviews).values(part);

    return recalculateProductRatings(exec, activity.reviews.map((r) => r.productId));
};
