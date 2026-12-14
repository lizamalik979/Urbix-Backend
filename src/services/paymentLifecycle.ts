import mongoose, { type ClientSession, type Types } from 'mongoose';
import { Order, type OrderDocument } from '../models/order.model.js';
import { Payment, type PaymentDocument } from '../models/payment.model.js';
import { User } from '../models/user.model.js';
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

type Id = string | Types.ObjectId;
const log = logger.child({ component: 'payments' });

export interface LifecycleResult {
    payment: PaymentDocument | null;
    order: OrderDocument | null;
}

export interface PaymentTransitionResult extends LifecycleResult {
    changed: boolean;
}

/**
 * Remove the ordered lines from the buyer's cart (leaves anything added after checkout). Orders placed with
 * "Buy now" (`keepCart`) didn't come from the cart, so it is left alone.
 */
type CartOrder = Pick<OrderDocument, 'items' | 'userId'> & { keepCart?: boolean | null };

export const removeOrderedItemsFromCart = async (order: CartOrder, session: ClientSession | null = null): Promise<void> => {
    if (order.keepCart) return;
    const unset: Record<string, ''> = {};
    for (const item of order.items || []) {
        const pid = item.productId?.toString();
        const label = item.size;
        if (!pid || typeof label !== 'string' || !label || label.includes('.') || label.startsWith('$')) continue;
        unset[`cartData.${pid}.${label}`] = '';
    }
    if (Object.keys(unset).length === 0) return;
    await User.updateOne({ _id: order.userId }, { $unset: unset }, session ? { session } : {});
};

/**
 * Apply a successful payment to its order. Every write is conditional on the order's current state,
 * so it can't overwrite a concurrent cancellation (or vice versa), and it is idempotent: calling it
 * again for an order that is already paid changes nothing. Returns the order as it ends up.
 */
const applyPaymentToOrder = async (orderId: Id): Promise<OrderDocument | null> => {
    const after = { returnDocument: 'after' as const };

    // 1. Normal case: awaiting payment → Paid + Placed
    let order = await Order.findOneAndUpdate(
        { _id: orderId, fulfillmentStatus: 'Pending', paymentStatus: 'Unpaid' },
        { $set: { paymentStatus: 'Paid', fulfillmentStatus: 'Placed', reservationExpiresAt: null } },
        after
    );
    if (order) return order;

    // 2. Already moved on (an older cash-on-delivery order) but not marked paid yet
    order = await Order.findOneAndUpdate(
        { _id: orderId, fulfillmentStatus: { $nin: ['Pending', 'Cancelled'] }, paymentStatus: 'Unpaid' },
        { $set: { paymentStatus: 'Paid', reservationExpiresAt: null } },
        after
    );
    if (order) return order;

    // 3. Cancelled before the money arrived. Claim the order by marking it paid (only one caller wins).
    const claimed = await Order.findOneAndUpdate(
        { _id: orderId, fulfillmentStatus: 'Cancelled', paymentStatus: 'Unpaid' },
        { $set: { paymentStatus: 'Paid', reservationExpiresAt: null } },
        after
    );
    if (!claimed) {
        // Already paid / refunded, or the order is gone: nothing to do
        return Order.findById(orderId);
    }

    const flagForRefund = (why: string) => Order.findOneAndUpdate(
        { _id: orderId, fulfillmentStatus: 'Cancelled' },
        { $set: { requiresRefund: true, cancellationReason: why } },
        after
    );

    if (claimed.cancelledBy === 'admin') {
        // An admin cancelled it on purpose: don't revive it, give the money back instead
        log.error('order.paid_after_admin_cancel', { orderId, razorpayOrderId: claimed.razorpayOrderId, action: 'refund from the Razorpay dashboard' });
        const flagged = await flagForRefund('Paid after the order was cancelled by the store — refund it from the gateway dashboard');
        // The cancel's own release skips paid orders, so if the claim got in first the stock is still
        // held: give it back here (a no-op when it was already released)
        await releaseOrderStock(orderId, { onlyIfCancelled: true }).catch((err: unknown) =>
            log.error('order.restock_after_admin_cancel_failed', { orderId, err }));
        return flagged;
    }

    const restocked = await reReserveOrderStock(orderId);
    if (restocked) {
        const revived = await Order.findOneAndUpdate(
            { _id: orderId, fulfillmentStatus: 'Cancelled' },
            { $set: { fulfillmentStatus: 'Placed', cancelledAt: null, cancellationReason: null, cancelledBy: null } },
            after
        );
        return revived || Order.findById(orderId);
    }
    log.error('order.paid_after_cancel_out_of_stock', { orderId, razorpayOrderId: claimed.razorpayOrderId, action: 'refund from the Razorpay dashboard' });
    return flagForRefund('Payment received after the order was cancelled and the items are no longer in stock — refund it from the gateway dashboard');
};

/**
 * Mark a payment successful and its order paid. Idempotent and safe to retry: if an earlier attempt
 * marked the payment but failed before updating the order, a retry finishes the order update.
 */
export const markPaymentSucceeded = async (
    paymentId: Id,
    { razorpayPaymentId = null, method = null }: { razorpayPaymentId?: string | null; method?: string | null } = {}
): Promise<{ payment: PaymentDocument; order: OrderDocument; changed: boolean }> => {
    const set: Record<string, unknown> = { status: 'Success', errorMessage: null };
    if (razorpayPaymentId) set.razorpayPaymentId = razorpayPaymentId;
    if (method) set.paymentMethod = method;

    const transitioned = await Payment.findOneAndUpdate(
        { _id: paymentId, status: { $in: ['Initiated', 'Failed'] } },
        { $set: set },
        { returnDocument: 'after' }
    );
    const payment = transitioned || await Payment.findById(paymentId);
    if (!payment) throw new ApiError(404, 'Payment record not found');

    // A refunded record must not re-open its order
    if (payment.status !== 'Success') {
        const order = await Order.findById(payment.orderId);
        if (!order) throw new ApiError(404, 'Order linked to this payment was not found');
        return { payment, order, changed: false };
    }

    const order = await applyPaymentToOrder(payment.orderId);
    if (!order) throw new ApiError(404, 'Order linked to this payment was not found');

    if (transitioned) {
        await removeOrderedItemsFromCart(order).catch((err: unknown) =>
            log.warn('cart.clear_failed', { orderId: order._id, err }));
    }

    return { payment, order, changed: Boolean(transitioned) };
};

/**
 * Record a refund on a paid payment. `refundedPaise` is the total refunded so far, as the gateway
 * reports it; refunds only add up, so an older (out-of-order) event never lowers the stored total.
 * When the whole amount has been refunded the payment becomes Refunded and its order Refunded (which
 * also clears `requiresRefund`). Idempotent: a retry finishes whatever an earlier call left undone.
 * Stock and fulfillment are not touched: an unshipped order can then be cancelled by an admin.
 */
export const markPaymentRefunded = async (
    paymentId: Id,
    { refundedPaise, full }: { refundedPaise: number; full: boolean }
): Promise<{ payment: PaymentDocument; order: OrderDocument | null; changed: boolean }> => {
    const raised = await Payment.updateOne(
        { _id: paymentId, status: { $in: ['Success', 'Refunded'] }, refundedPaise: { $not: { $gte: refundedPaise } } },
        { $set: { refundedPaise, amountRefunded: fromPaise(refundedPaise), lastRefundedAt: new Date() } }
    );
    let changed = raised.modifiedCount === 1;

    if (full) {
        const refunded = await Payment.updateOne({ _id: paymentId, status: 'Success' }, { $set: { status: 'Refunded' } });
        changed = changed || refunded.modifiedCount === 1;
    }

    const payment = await Payment.findById(paymentId);
    if (!payment) throw new ApiError(404, 'Payment record not found');

    let order: OrderDocument | null = null;
    if (payment.status === 'Refunded') {
        order = await Order.findOneAndUpdate(
            { _id: payment.orderId, paymentStatus: 'Paid' },
            { $set: { paymentStatus: 'Refunded', requiresRefund: false } },
            { returnDocument: 'after' }
        );
        changed = changed || Boolean(order);
    }
    order ??= await Order.findById(payment.orderId);
    return { payment, order, changed };
};

/**
 * Cancel an order that hasn't been paid and give its stock back (once).
 * Returns the cancelled order, or null if the order was no longer cancellable.
 */
export const cancelUnpaidOrder = async (
    orderId: Id,
    reason: string,
    { source = 'system' }: { source?: 'system' | 'admin' } = {}
): Promise<OrderDocument | null> => {
    const order = await Order.findOneAndUpdate(
        {
            _id: orderId,
            fulfillmentStatus: { $nin: ['Cancelled', 'Delivered'] },
            paymentStatus: { $in: ['Unpaid', 'Refunded'] }
        },
        { $set: { fulfillmentStatus: 'Cancelled', cancelledAt: new Date(), cancellationReason: reason, cancelledBy: source, reservationExpiresAt: null } },
        { returnDocument: 'after' }
    );
    if (!order) return null;
    // Only while still cancelled and unpaid: a payment that arrived meanwhile claims the order and
    // keeps its stock (the order is then revived), so releasing it now would let it be sold twice
    await releaseOrderStock(order._id, { onlyIfCancelled: true, unlessPaid: true });
    await Payment.updateMany(
        { orderId: order._id, status: 'Initiated' },
        { $set: { status: 'Failed', errorMessage: reason } }
    );
    return order;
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
        beforeCancel?: (orderId: Types.ObjectId) => Promise<boolean>;
        shouldStop?: () => boolean;
    } = {}
) => {
    const expired = await Order.find({
        paymentStatus: 'Unpaid',
        fulfillmentStatus: 'Pending',
        reservationExpiresAt: { $ne: null, $lte: new Date() }
    }).select('_id').limit(limit).lean();

    let released = 0;
    let paidLate = 0;
    let deferred = 0;
    // Repair: orders whose restock didn't happen after cancelling (e.g. the process stopped in between).
    // Old orders without the stockReleased field are left alone.
    const stuck = await Order.find({
        fulfillmentStatus: 'Cancelled',
        stockReleased: false,
        requiresRefund: { $ne: true },
        cancelledAt: { $lte: new Date(Date.now() - 2 * 60 * 1000) }
    }).select('_id').limit(limit).lean();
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

export const isValidId = (id: unknown): boolean => Boolean(id) && mongoose.isValidObjectId(id);
