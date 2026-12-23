import { and, eq, inArray, isNotNull, isNull, lt, lte, notInArray, or, type SQL } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { withTransaction, affectedRows, type Executor } from '../db/tx.js';
import { cartItems, orders, payments } from '../db/schema/commerce.js';
import { isValidId as isId } from '../db/ids.js';
import { loadOrder, type OrderRecord } from '../repositories/orders.js';
import { loadPayment, type PaymentRecord } from '../repositories/payments.js';
import { ApiError } from '../utils/ApiError.js';
import { releaseOrderStock, reReserveOrderStock } from '../utils/inventory.js';
import { fromPaise } from '../utils/money.js';
import { logger } from '../utils/logger.js';

/**
 * Payment state machine shared by checkout, client-side verification, webhooks, reconciliation and
 * the reservation sweeper. Every transition is a conditional (atomic) update on the current status,
 * so duplicate or out-of-order gateway events can't move a payment backwards:
 *
 *   Initiated ──► Success
 *       │  ▲
 *       ▼  │ (a late success still wins: the order is revived, or flagged for a manual refund)
 *     Failed  (only when the order is cancelled or its payment window expires)
 *
 *   Success ──► Refunded  (whole amount refunded; see markPaymentRefunded)
 *
 * A failed payment *attempt* doesn't fail the record: the customer can retry on the same Razorpay
 * order, so attempts are only recorded (recordAttempts in services/razorpay.ts).
 */

const log = logger.child({ component: 'payments' });

export interface LifecycleResult {
    payment: PaymentRecord | null;
    order: OrderRecord | null;
}

export interface PaymentTransitionResult extends LifecycleResult {
    changed: boolean;
}

/** The order fields clearing the cart needs. */
export interface CartOrder {
    userId: string;
    keepCart?: boolean | null;
    items?: Array<{ productId?: string | null; size?: string | null }> | null;
}

/** The cart lines (productId + variant label) an order's payment removes; none for a "Buy now" order. */
export const cartLinesToRemove = (order: CartOrder): Array<{ productId: string; label: string }> => {
    if (order.keepCart) return [];
    const lines = new Map<string, { productId: string; label: string }>();
    for (const item of order.items || []) {
        const productId = item.productId ? String(item.productId) : '';
        const label = item.size;
        if (!productId || typeof label !== 'string' || !label || label.includes('.') || label.startsWith('$')) continue;
        lines.set(`${productId}\u0000${label}`, { productId, label });
    }
    return [...lines.values()];
};

/**
 * Remove the ordered lines from the buyer's cart (leaves anything added after checkout). Orders placed with
 * "Buy now" (`keepCart`) didn't come from the cart, so it is left alone.
 */
export const removeOrderedItemsFromCart = async (order: CartOrder, exec: Executor = db): Promise<void> => {
    const lines = cartLinesToRemove(order);
    if (lines.length === 0) return;
    await exec
        .delete(cartItems)
        .where(and(
            eq(cartItems.userId, order.userId),
            or(...lines.map((l) => and(eq(cartItems.productId, l.productId), eq(cartItems.label, l.label))))
        ));
};

/** UPDATE orders … WHERE id AND conditions; true when the order matched. */
const updateOrderIf = async (orderId: string, conditions: SQL[], set: Partial<typeof orders.$inferInsert>): Promise<boolean> => {
    const result = await db.update(orders).set(set).where(and(eq(orders._id, orderId), ...conditions));
    return affectedRows(result) === 1;
};

/**
 * Apply a successful payment to its order. Every write is conditional on the order's current state,
 * so it can't overwrite a concurrent cancellation (or vice versa), and it is idempotent: calling it
 * again for an order that is already paid changes nothing. Returns the order as it ends up.
 */
const applyPaymentToOrder = async (orderId: string): Promise<OrderRecord | null> => {
    // 1. Normal case: awaiting payment → Paid + Placed
    if (await updateOrderIf(
        orderId,
        [eq(orders.fulfillmentStatus, 'Pending'), eq(orders.paymentStatus, 'Unpaid')],
        { paymentStatus: 'Paid', fulfillmentStatus: 'Placed', reservationExpiresAt: null }
    )) return loadOrder(db, orderId);

    // 2. Already moved on (an older cash-on-delivery order) but not marked paid yet
    if (await updateOrderIf(
        orderId,
        [notInArray(orders.fulfillmentStatus, ['Pending', 'Cancelled']), eq(orders.paymentStatus, 'Unpaid')],
        { paymentStatus: 'Paid', reservationExpiresAt: null }
    )) return loadOrder(db, orderId);

    // 3. Cancelled before the money arrived. Claim the order by marking it paid (only one caller wins).
    const claimed = await updateOrderIf(
        orderId,
        [eq(orders.fulfillmentStatus, 'Cancelled'), eq(orders.paymentStatus, 'Unpaid')],
        { paymentStatus: 'Paid', reservationExpiresAt: null }
    );
    // Already paid / refunded, or the order is gone: nothing to do
    if (!claimed) return loadOrder(db, orderId);
    const claimedOrder = await loadOrder(db, orderId);

    const flagForRefund = async (why: string) =>
        (await updateOrderIf(orderId, [eq(orders.fulfillmentStatus, 'Cancelled')], { requiresRefund: true, cancellationReason: why }))
            ? loadOrder(db, orderId)
            : null;

    if (claimedOrder?.cancelledBy === 'admin') {
        // An admin cancelled it on purpose: don't revive it, give the money back instead
        log.error('order.paid_after_admin_cancel', { orderId, razorpayOrderId: claimedOrder.razorpayOrderId, action: 'refund from the Razorpay dashboard' });
        const flagged = await flagForRefund('Paid after the order was cancelled by the store — refund it from the gateway dashboard');
        // The cancel's own release skips paid orders, so if the claim got in first the stock is still
        // held: give it back here (a no-op when it was already released)
        await releaseOrderStock(orderId, { onlyIfCancelled: true }).catch((err: unknown) =>
            log.error('order.restock_after_admin_cancel_failed', { orderId, err }));
        return flagged;
    }

    const restocked = await reReserveOrderStock(orderId);
    if (restocked) {
        await updateOrderIf(
            orderId,
            [eq(orders.fulfillmentStatus, 'Cancelled')],
            { fulfillmentStatus: 'Placed', cancelledAt: null, cancellationReason: null, cancelledBy: null }
        );
        return loadOrder(db, orderId);
    }
    log.error('order.paid_after_cancel_out_of_stock', { orderId, razorpayOrderId: claimedOrder?.razorpayOrderId, action: 'refund from the Razorpay dashboard' });
    return flagForRefund('Payment received after the order was cancelled and the items are no longer in stock — refund it from the gateway dashboard');
};

/**
 * Mark a payment successful and its order paid. Idempotent and safe to retry: if an earlier attempt
 * marked the payment but failed before updating the order, a retry finishes the order update.
 */
export const markPaymentSucceeded = async (
    paymentId: string,
    { razorpayPaymentId = null, method = null }: { razorpayPaymentId?: string | null; method?: string | null } = {}
): Promise<{ payment: PaymentRecord; order: OrderRecord; changed: boolean }> => {
    const set: Partial<typeof payments.$inferInsert> = { status: 'Success', errorMessage: null };
    if (razorpayPaymentId) set.razorpayPaymentId = razorpayPaymentId;
    if (method) set.paymentMethod = method.slice(0, 50);

    const result = await db
        .update(payments)
        .set(set)
        .where(and(eq(payments._id, paymentId), inArray(payments.status, ['Initiated', 'Failed'])));
    const transitioned = affectedRows(result) === 1;
    const payment = await loadPayment(db, paymentId);
    if (!payment) throw new ApiError(404, 'Payment record not found');

    // A refunded record must not re-open its order
    if (payment.status !== 'Success') {
        const order = await loadOrder(db, payment.orderId);
        if (!order) throw new ApiError(404, 'Order linked to this payment was not found');
        return { payment, order, changed: false };
    }

    const order = await applyPaymentToOrder(payment.orderId);
    if (!order) throw new ApiError(404, 'Order linked to this payment was not found');

    if (transitioned) {
        await removeOrderedItemsFromCart(order).catch((err: unknown) =>
            log.warn('cart.clear_failed', { orderId: order._id, err }));
    }

    return { payment, order, changed: transitioned };
};

/**
 * Record a refund on a paid payment. `refundedPaise` is the total refunded so far, as the gateway
 * reports it; refunds only add up, so an older (out-of-order) event never lowers the stored total.
 * When the whole amount has been refunded the payment becomes Refunded and its order Refunded (which
 * also clears `requiresRefund`). Idempotent: a retry finishes whatever an earlier call left undone.
 * Stock and fulfillment are not touched: an unshipped order can then be cancelled by an admin.
 */
export const markPaymentRefunded = async (
    paymentId: string,
    { refundedPaise, full }: { refundedPaise: number; full: boolean }
): Promise<{ payment: PaymentRecord; order: OrderRecord | null; changed: boolean }> => {
    const raised = await db
        .update(payments)
        .set({ refundedPaise, amountRefunded: fromPaise(refundedPaise), lastRefundedAt: new Date() })
        .where(and(
            eq(payments._id, paymentId),
            inArray(payments.status, ['Success', 'Refunded']),
            // { refundedPaise: { $not: { $gte: x } } }: unset, or below x
            or(isNull(payments.refundedPaise), lt(payments.refundedPaise, refundedPaise))
        ));
    let changed = affectedRows(raised) === 1;

    if (full) {
        const refunded = await db
            .update(payments)
            .set({ status: 'Refunded' })
            .where(and(eq(payments._id, paymentId), eq(payments.status, 'Success')));
        changed = changed || affectedRows(refunded) === 1;
    }

    const payment = await loadPayment(db, paymentId);
    if (!payment) throw new ApiError(404, 'Payment record not found');

    let order: OrderRecord | null = null;
    if (payment.status === 'Refunded') {
        const marked = await updateOrderIf(
            payment.orderId,
            [eq(orders.paymentStatus, 'Paid')],
            { paymentStatus: 'Refunded', requiresRefund: false }
        );
        if (marked) {
            order = await loadOrder(db, payment.orderId);
            changed = true;
        }
    }
    order ??= await loadOrder(db, payment.orderId);
    return { payment, order, changed };
};

/**
 * Cancel an order that hasn't been paid and give its stock back (once), in one transaction.
 * Returns the cancelled order, or null if the order was no longer cancellable.
 */
export const cancelUnpaidOrder = async (
    orderId: string,
    reason: string,
    { source = 'system' }: { source?: 'system' | 'admin' } = {}
): Promise<OrderRecord | null> => {
    const cancelled = await withTransaction(async (tx) => {
        const result = await tx
            .update(orders)
            .set({ fulfillmentStatus: 'Cancelled', cancelledAt: new Date(), cancellationReason: reason, cancelledBy: source, reservationExpiresAt: null })
            .where(and(
                eq(orders._id, orderId),
                notInArray(orders.fulfillmentStatus, ['Cancelled', 'Delivered']),
                inArray(orders.paymentStatus, ['Unpaid', 'Refunded'])
            ));
        if (affectedRows(result) !== 1) return null;
        // The order as the cancellation left it (the response shows it before the restock flag flips)
        const order = await loadOrder(tx, orderId);
        // Only while still cancelled and unpaid: a payment that claimed the order keeps its stock
        await releaseOrderStock(orderId, { tx, onlyIfCancelled: true, unlessPaid: true });
        await tx
            .update(payments)
            .set({ status: 'Failed', errorMessage: reason })
            .where(and(eq(payments.orderId, orderId), eq(payments.status, 'Initiated')));
        return order;
    });
    return cancelled;
};

/**
 * Cancel online orders whose payment window passed and release their stock.
 * `beforeCancel` lets the caller check the gateway first: it returns true when the order turned out to
 * be paid (so it must not be cancelled), and throwing leaves the order for the next run.
 * Run through services/paymentJobs.ts, which holds the job lock.
 */
export const releaseExpiredReservations = async (
    { limit = 100, beforeCancel, shouldStop = () => false }: {
        limit?: number;
        beforeCancel?: (orderId: string) => Promise<boolean>;
        shouldStop?: () => boolean;
    } = {}
) => {
    const now = new Date();
    // Uses idx_orders_reservation (payment_status, fulfillment_status, reservation_expires_at)
    const expired = await db
        .select({ _id: orders._id })
        .from(orders)
        .where(and(
            eq(orders.paymentStatus, 'Unpaid'),
            eq(orders.fulfillmentStatus, 'Pending'),
            isNotNull(orders.reservationExpiresAt),
            lte(orders.reservationExpiresAt, now)
        ))
        .limit(limit);

    let released = 0;
    let paidLate = 0;
    let deferred = 0;
    // Repair: cancelled orders whose stock is still held (a restock that failed and rolled back)
    const stuck = await db
        .select({ _id: orders._id })
        .from(orders)
        .where(and(
            eq(orders.fulfillmentStatus, 'Cancelled'),
            eq(orders.stockReleased, false),
            eq(orders.requiresRefund, false),
            lte(orders.cancelledAt, new Date(Date.now() - 2 * 60 * 1000))
        ))
        .limit(limit);
    for (const { _id } of stuck) {
        try {
            // unlessPaid: a late payment may be claiming this order right now (see cancelUnpaidOrder)
            if (await releaseOrderStock(_id, { onlyIfCancelled: true, unlessPaid: true })) released += 1;
        } catch (err) {
            log.error('reservation.restock_failed', { orderId: _id, err });
        }
    }

    for (const { _id } of expired) {
        if (shouldStop()) break;
        try {
            if (beforeCancel && await beforeCancel(_id)) {
                paidLate += 1;
                continue;
            }
        } catch (err) {
            // Couldn't confirm with the gateway: keep holding the stock rather than cancel a paid order
            deferred += 1;
            log.warn('reservation.check_failed', { orderId: _id, err });
            continue;
        }
        try {
            const cancelled = await cancelUnpaidOrder(_id, 'Payment not completed in time');
            if (cancelled) released += 1;
        } catch (err) {
            log.error('reservation.release_failed', { orderId: _id, err });
        }
    }
    return { checked: expired.length, released, paidLate, deferred };
};

export const isValidId = (id: unknown): boolean => isId(id);
