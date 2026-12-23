import type { Types } from 'mongoose';
import { Payment, type PaymentDocument } from '../models/payment.model.js';
import { isRazorpayConfigured } from '../utils/gateways.js';
import { logger } from '../utils/logger.js';
import { withJobLock, type LockedRun } from './jobLock.js';
import { releaseExpiredReservations } from './paymentLifecycle.js';
import { fetchRazorpayOrderPayments, recordAttempts, settleRazorpayPayment, type SettleOutcome } from './razorpay.js';

/**
 * Background payment jobs. Each runs under its own lock (services/jobLock.ts), so any number of server
 * instances, the in-process timer and the cron endpoint can all trigger them safely.
 *
 *  - reconcile: asks Razorpay about online payments we still consider open, and settles any that
 *    were paid but whose verify call and webhook both never arrived (or failed).
 *  - release-expired: cancels unpaid online orders past their payment window and releases their
 *    stock, after first asking Razorpay whether they were paid.
 */

const log = logger.child({ component: 'payment-jobs' });

// Give the customer's own verify call (and the webhook) a head start before polling the gateway
const RECONCILE_MIN_AGE_MS = 2 * 60 * 1000;
// Razorpay returns authorized-but-uncaptured payments to the customer after a few days; nothing older is checked
const RECONCILE_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
// Check the same record at most this often
const RECONCILE_RECHECK_MS = 5 * 60 * 1000;

const isGatewayOrderId = (id: unknown): id is string => typeof id === 'string' && id.startsWith('order_');

/**
 * Ask Razorpay for every payment made on this record's Razorpay order, store them in the attempt
 * history, and settle the first that is captured or authorized. Returns the outcome, or null if
 * nothing was paid.
 */
export const reconcileRazorpayRecord = async (record: PaymentDocument): Promise<SettleOutcome | null> => {
    if (!isGatewayOrderId(record.razorpayOrderId)) return null;
    const attempts = await fetchRazorpayOrderPayments(record.razorpayOrderId);
    await Payment.updateOne({ _id: record._id }, { $set: { lastReconciledAt: new Date() } });
    // Failed attempts are recorded too, even when nothing gets settled
    await recordAttempts(record._id, attempts.filter((p) => p.order_id === record.razorpayOrderId));

    // Captured first; then authorized ones (settling captures them)
    const candidates = [
        ...attempts.filter((p) => p.status === 'captured'),
        ...attempts.filter((p) => p.status === 'authorized')
    ];
    let last: SettleOutcome | null = null;
    for (const entity of candidates) {
        const outcome = await settleRazorpayPayment(record, entity, { source: 'reconcile', knownAttempts: attempts });
        if (outcome.kind === 'succeeded' || outcome.kind === 'duplicate_payment') return outcome;
        last = outcome;
    }
    return last;
};

export const reconcileRazorpayPayments = async (
    { limit = 50, shouldStop = () => false }: { limit?: number; shouldStop?: () => boolean } = {}
) => {
    if (!isRazorpayConfigured()) return { checked: 0, settled: 0, errors: 0, skipped: 'razorpay not configured' };
    const now = Date.now();
    const records = await Payment.find({
        // Failed covers orders cancelled after their window, which can still be paid late
        status: { $in: ['Initiated', 'Failed'] },
        razorpayOrderId: /^order_/,
        createdAt: { $lte: new Date(now - RECONCILE_MIN_AGE_MS), $gte: new Date(now - RECONCILE_MAX_AGE_MS) },
        $or: [{ lastReconciledAt: null }, { lastReconciledAt: { $lte: new Date(now - RECONCILE_RECHECK_MS) } }]
    }).sort({ lastReconciledAt: 1, createdAt: 1, _id: 1 }).limit(limit);

    let checked = 0;
    let settled = 0;
    let errors = 0;
    for (const record of records) {
        if (shouldStop()) break;
        checked += 1;
        try {
            const outcome = await reconcileRazorpayRecord(record);
            if (outcome?.kind === 'succeeded' && outcome.changed) {
                settled += 1;
                log.warn('reconcile.settled', { paymentId: record._id, orderId: record.orderId, note: 'paid but not yet recorded; verify/webhook was missed' });
            }
        } catch (err) {
            errors += 1;
            log.error('reconcile.record_failed', { paymentId: record._id, orderId: record.orderId, err });
        }
    }
    return { checked, settled, errors };
};

/** Before cancelling an expired order: true if Razorpay says it has been paid (it is then settled). */
const paidAtGateway = async (orderId: Types.ObjectId): Promise<boolean> => {
    const record = await Payment.findOne({ orderId }).sort({ createdAt: -1, _id: -1 });
    if (!record || !isRazorpayConfigured() || !isGatewayOrderId(record.razorpayOrderId)) return false;
    const outcome = await reconcileRazorpayRecord(record);
    return outcome?.kind === 'succeeded' || outcome?.kind === 'duplicate_payment';
};

/**
 * Before deleting an unpaid order: ask Razorpay about every gateway order recorded for it, settling any
 * payment found there. Returns true when Razorpay holds a captured or authorized payment for it (even one
 * that couldn't be settled, e.g. an amount mismatch): the order and its payment records must then be kept.
 * Throws when there are gateway orders but Razorpay can't be asked, so the caller refuses to delete.
 */
export const isOrderPaidAtGateway = async (orderId: Types.ObjectId): Promise<boolean> => {
    const records = await Payment.find({ orderId, razorpayOrderId: /^order_/ });
    if (records.length === 0) return false;
    if (!isRazorpayConfigured()) throw new Error('Razorpay is not configured, so this order\'s payments cannot be checked');
    for (const record of records) {
        const outcome = await reconcileRazorpayRecord(record);
        if (outcome) return true;
    }
    return false;
};

export interface PaymentJobsResult {
    reconcile: LockedRun<Awaited<ReturnType<typeof reconcileRazorpayPayments>>> | { ran: false; reason: 'error' };
    releaseExpired: LockedRun<Awaited<ReturnType<typeof releaseExpiredReservations>>> | { ran: false; reason: 'error' };
}

/** Run both jobs, reconciliation first. A failing job doesn't stop the other. */
export const runPaymentJobs = async (): Promise<PaymentJobsResult> => {
    const reconcile = await withJobLock('payments:reconcile', { ttlMs: 5 * 60 * 1000 }, ({ shouldStop }) =>
        reconcileRazorpayPayments({ shouldStop })
    ).catch(() => ({ ran: false as const, reason: 'error' as const }));

    const releaseExpired = await withJobLock('orders:release-expired', { ttlMs: 5 * 60 * 1000 }, ({ shouldStop }) =>
        releaseExpiredReservations({ limit: 200, beforeCancel: paidAtGateway, shouldStop })
    ).catch(() => ({ ran: false as const, reason: 'error' as const }));

    return { reconcile, releaseExpired };
};

let lastTrigger = 0;
/** Fire-and-forget run, at most once a minute per instance (e.g. from checkout on serverless hosting). */
export const maybeRunPaymentJobs = (): void => {
    if (Date.now() - lastTrigger < 60 * 1000) return;
    lastTrigger = Date.now();
    runPaymentJobs().catch((err: unknown) => log.error('jobs.failed', { err }));
};
