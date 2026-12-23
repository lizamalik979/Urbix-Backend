import crypto from 'crypto';
import { and, eq, ne, sql } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { withTransaction } from '../db/tx.js';
import { paymentAttempts, payments, type PaymentAttemptRow } from '../db/schema/commerce.js';
import type { OrderRecord } from '../repositories/orders.js';
import { loadAttempts, loadPayment, type PaymentRecord } from '../repositories/payments.js';
import { getRazorpay } from '../utils/gateways.js';
import { CURRENCY, expectedPaise, isStoreCurrency } from '../utils/money.js';
import { withRetry } from '../utils/retry.js';
import { logger } from '../utils/logger.js';
import { markPaymentRefunded, markPaymentSucceeded } from './paymentLifecycle.js';

/**
 * Settling Razorpay payments. Client-side verification, webhooks and the reconciliation job all end up
 * in settleRazorpayPayment(), so the same checks apply whichever path sees the payment first:
 *
 *  1. The Razorpay payment belongs to our Razorpay order, is in INR, and is for exactly the amount we
 *     asked for (in paise). Anything else is rejected and logged; the order is not marked paid.
 *  2. An authorized (not yet captured) payment is captured for that exact amount.
 *  3. Only a captured payment marks the order paid. Doing it twice is a no-op.
 *  4. A second captured payment on an order that is already paid is recorded for a manual refund.
 *
 * Refunds are issued from the Razorpay dashboard; applyRazorpayRefund() records them (refund.processed
 * webhook) on the payment record and, once the whole amount is refunded, on the order.
 *
 * Every payment seen on the Razorpay order (failed ones included) is stored in the record's attempt history
 * (payment_attempts).
 */

const log = logger.child({ component: 'razorpay' });

/** The fields of a Razorpay payment entity we rely on (webhook payload or API response). */
export interface RazorpayPaymentEntity {
    id: string;
    order_id?: string | null;
    amount: number | string;
    currency: string;
    status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed' | string;
    method?: string | null;
    created_at?: number | null;          // unix seconds
    error_code?: string | null;
    error_description?: string | null;
    error_reason?: string | null;
    error_source?: string | null;
    error_step?: string | null;
    amount_refunded?: number | string | null;   // paise refunded so far
    refund_status?: 'partial' | 'full' | string | null;
}

export type SettleOutcome =
    | { kind: 'succeeded'; payment: PaymentRecord; order: OrderRecord; changed: boolean }
    | { kind: 'duplicate_payment'; payment: PaymentRecord; order: OrderRecord }
    | { kind: 'mismatch'; reason: 'order_mismatch' | 'currency_mismatch' | 'amount_mismatch' }
    | { kind: 'not_captured'; gatewayStatus: string };

type SettleSource = 'verify' | 'webhook' | 'reconcile';
type SettleRecord = Pick<PaymentRecord, '_id' | 'orderId' | 'razorpayOrderId' | 'amount' | 'amountPaise'>;

/**
 * Constant-time check of Razorpay's checkout signature: HMAC-SHA256(order_id + "|" + payment_id)
 * with the API key secret, hex-encoded.
 */
export const isValidCheckoutSignature = (
    { orderId, paymentId, signature }: { orderId: string; paymentId: string; signature: string },
    secret: string
): boolean => isValidHmac(`${orderId}|${paymentId}`, signature, secret);

/** Constant-time HMAC-SHA256 (hex) comparison; false for anything malformed. */
export const isValidHmac = (payload: string | Buffer, signature: unknown, secret: string): boolean => {
    if (!secret || typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
    const expected = crypto.createHmac('sha256', secret).update(payload).digest();
    const provided = Buffer.from(signature, 'hex');
    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
};

/** Why `entity` can't settle `record`, or null when it matches exactly. */
export const mismatchReason = (
    record: Pick<PaymentRecord, 'razorpayOrderId' | 'amount'> & { amountPaise?: number | null },
    entity: Pick<RazorpayPaymentEntity, 'order_id' | 'currency' | 'amount'>
): 'order_mismatch' | 'currency_mismatch' | 'amount_mismatch' | null => {
    if (!record.razorpayOrderId || entity.order_id !== record.razorpayOrderId) return 'order_mismatch';
    if (!isStoreCurrency(entity.currency)) return 'currency_mismatch';
    const paid = Number(entity.amount);
    if (!Number.isSafeInteger(paid) || paid !== expectedPaise(record)) return 'amount_mismatch';
    return null;
};

export const fetchRazorpayPayment = (paymentId: string): Promise<RazorpayPaymentEntity> =>
    withRetry(() => getRazorpay().payments.fetch(paymentId) as Promise<RazorpayPaymentEntity>, {
        label: 'razorpay.payments.fetch'
    });

export const fetchRazorpayOrderPayments = async (orderId: string): Promise<RazorpayPaymentEntity[]> => {
    const res = await withRetry(() => getRazorpay().orders.fetchPayments(orderId), { label: 'razorpay.orders.fetchPayments' });
    return (res?.items || []) as RazorpayPaymentEntity[];
};

/**
 * Capture an authorized payment for its exact amount. Safe to repeat: if it was already captured
 * (Razorpay answers 400), the payment is fetched again and returned as it now stands.
 */
export const captureRazorpayPayment = async (entity: RazorpayPaymentEntity): Promise<RazorpayPaymentEntity> => {
    try {
        return await withRetry(
            () => getRazorpay().payments.capture(entity.id, Number(entity.amount), CURRENCY) as Promise<RazorpayPaymentEntity>,
            { label: 'razorpay.payments.capture' }
        );
    } catch (err) {
        const status = Number((err as { statusCode?: unknown })?.statusCode);
        if (status >= 400 && status < 500) {
            const current = await fetchRazorpayPayment(entity.id);
            log.info('payment.capture_skipped', { razorpayPaymentId: entity.id, gatewayStatus: current.status, err });
            return current;
        }
        throw err;
    }
};

// ---------- Attempt history ----------

// A later status never goes back to an earlier one (webhooks can arrive out of order)
const STATUS_RANK: Record<string, number> = { created: 0, failed: 1, authorized: 1, captured: 2, refunded: 3 };
const rank = (status: string) => STATUS_RANK[status] ?? 0;
const textOrNull = (v: unknown, max = 500) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** Our stored form of one Razorpay payment on the order. */
export const toAttempt = (entity: RazorpayPaymentEntity) => ({
    razorpayPaymentId: entity.id,
    status: String(entity.status).slice(0, 20),
    method: textOrNull(entity.method, 50),
    amountPaise: Number.isSafeInteger(Number(entity.amount)) ? Number(entity.amount) : null,
    errorCode: textOrNull(entity.error_code, 100),
    errorDescription: textOrNull(entity.error_description),
    errorReason: textOrNull(entity.error_reason, 255),
    errorSource: textOrNull(entity.error_source, 100),
    errorStep: textOrNull(entity.error_step, 100),
    createdAt: typeof entity.created_at === 'number' ? new Date(entity.created_at * 1000) : null,
    recordedAt: new Date()
});

export interface AttemptLike {
    razorpayPaymentId: string;
    status: string;
    errorDescription?: string | null;
    createdAt?: Date | null;
    recordedAt?: Date | null;
    attempt?: number | null;
    [key: string]: unknown;
}

const timeOf = (a: AttemptLike) => {
    const t = (a.createdAt ?? a.recordedAt)?.valueOf();
    return typeof t === 'number' && Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
};

/**
 * Number the attempts in the order the customer made them and derive the summary:
 * how many failed, the latest failure reason, and which attempt (1-based) paid the order.
 */
export const summarizeAttempts = <T extends AttemptLike>(attempts: T[], paidWith: string | null | undefined) => {
    const numbered = [...attempts]
        .sort((a, b) => timeOf(a) - timeOf(b))
        .map((a, i) => ({ ...a, attempt: i + 1 }));
    const failed = numbered.filter((a) => a.status === 'failed');
    const won = paidWith ? numbered.find((a) => a.razorpayPaymentId === paidWith) : undefined;
    return {
        attempts: numbered,
        failedAttempts: failed.length,
        succeededOnAttempt: won?.attempt ?? null,
        lastFailureReason: failed.at(-1)?.errorDescription ?? null
    };
};

/**
 * Store (or update) the given Razorpay payments in the record's attempt history, then renumber the
 * attempts (in the order the customer made them) and update `failedAttempts`, `succeededOnAttempt` and the
 * last failure reason.
 *
 * Concurrency: everything happens in one transaction holding the payment row's lock, so concurrent webhooks
 * and verify calls are applied one after the other and can't lose an attempt or leave a stale count.
 */
export const recordAttempts = async (paymentRecordId: string, entities: RazorpayPaymentEntity[]): Promise<void> => {
    await withTransaction(async (tx) => {
        const [record] = await tx
            .select({ status: payments.status, razorpayPaymentId: payments.razorpayPaymentId })
            .from(payments)
            .where(eq(payments._id, paymentRecordId))
            .for('update');
        if (!record) return;
        const stored = (await loadAttempts(tx, [paymentRecordId])).get(paymentRecordId) ?? [];
        const byId = new Map(stored.map((a) => [a.razorpayPaymentId, { ...a }]));

        for (const entity of entities) {
            if (!entity?.id) continue;
            const attempt = toAttempt(entity);
            const known = byId.get(attempt.razorpayPaymentId);
            if (!known) {
                // New attempt: append it
                const row = { paymentId: paymentRecordId, position: byId.size, attempt: null, ...attempt };
                await tx.insert(paymentAttempts).values(row);
                byId.set(attempt.razorpayPaymentId, row);
                continue;
            }
            // Known attempt: refresh it, unless what we hold is already further along
            if (!(known.status in STATUS_RANK) || rank(known.status) > rank(attempt.status)) continue;
            const set: Partial<PaymentAttemptRow> = { status: attempt.status };
            if (attempt.method) set.method = attempt.method;
            if (attempt.errorCode) {
                Object.assign(set, {
                    errorCode: attempt.errorCode,
                    errorDescription: attempt.errorDescription,
                    errorReason: attempt.errorReason,
                    errorSource: attempt.errorSource,
                    errorStep: attempt.errorStep
                });
            }
            if (attempt.createdAt) set.createdAt = attempt.createdAt;
            await tx
                .update(paymentAttempts)
                .set(set)
                .where(and(eq(paymentAttempts.paymentId, paymentRecordId), eq(paymentAttempts.razorpayPaymentId, attempt.razorpayPaymentId)));
            Object.assign(known, set);
        }

        // Renumber in the order the attempts were made (the stored list order follows) and refresh the summary
        const summary = summarizeAttempts([...byId.values()] as unknown as Array<AttemptLike & { position: number }>, record.razorpayPaymentId);
        for (const [index, a] of summary.attempts.entries()) {
            const before = byId.get(a.razorpayPaymentId);
            if (before && before.attempt === a.attempt && before.position === index) continue;
            await tx
                .update(paymentAttempts)
                .set({ attempt: a.attempt, position: index })
                .where(and(eq(paymentAttempts.paymentId, paymentRecordId), eq(paymentAttempts.razorpayPaymentId, a.razorpayPaymentId)));
        }
        const set: Partial<typeof payments.$inferInsert> = {
            failedAttempts: summary.failedAttempts,
            succeededOnAttempt: summary.succeededOnAttempt,
            attemptsVersion: sql`${payments.attemptsVersion} + 1` as unknown as number
        };
        // While unpaid, show why the latest attempt failed
        if (record.status !== 'Success' && summary.lastFailureReason) set.errorMessage = summary.lastFailureReason;
        await tx.update(payments).set(set).where(eq(payments._id, paymentRecordId));
    });
};

/** Pull every payment on the Razorpay order into the attempt history (best effort). */
export const syncAttemptsFromRazorpay = async (record: Pick<PaymentRecord, '_id' | 'razorpayOrderId'>): Promise<void> => {
    if (!record.razorpayOrderId) return;
    try {
        await recordAttempts(record._id, await fetchRazorpayOrderPayments(record.razorpayOrderId));
    } catch (err) {
        log.warn('attempts.sync_failed', { paymentId: record._id, razorpayOrderId: record.razorpayOrderId, err });
    }
};

// ---------- Extra (duplicate) payments ----------

/**
 * Change a record's extra-payment lists under the row lock (the JSON column is read and written whole, so the
 * lock stands in for MongoDB's atomic $addToSet / $pull).
 */
const updateExtraPayments = (paymentRecordId: string, change: (extra: string[] | null, refunded: string[] | null) => {
    extraPaymentIds?: string[];
    refundedExtraPaymentIds?: string[];
} | null) =>
    withTransaction(async (tx) => {
        const [row] = await tx
            .select({ extraPaymentIds: payments.extraPaymentIds, refundedExtraPaymentIds: payments.refundedExtraPaymentIds })
            .from(payments)
            .where(eq(payments._id, paymentRecordId))
            .for('update');
        if (!row) return;
        const set = change(row.extraPaymentIds ?? null, row.refundedExtraPaymentIds ?? null);
        if (set) await tx.update(payments).set(set).where(eq(payments._id, paymentRecordId));
    });

/** $addToSet extraPaymentIds: an extra captured payment to refund by hand. */
const addExtraPayment = (paymentRecordId: string, razorpayPaymentId: string) =>
    updateExtraPayments(paymentRecordId, (extra) =>
        extra?.includes(razorpayPaymentId) ? null : { extraPaymentIds: [...(extra ?? []), razorpayPaymentId] });

/** $pull extraPaymentIds + $addToSet refundedExtraPaymentIds: an extra payment that has been fully refunded. */
const moveToRefundedExtraPayments = (paymentRecordId: string, razorpayPaymentId: string) =>
    updateExtraPayments(paymentRecordId, (extra, refunded) => {
        const set: { extraPaymentIds?: string[]; refundedExtraPaymentIds?: string[] } = {};
        if (extra) set.extraPaymentIds = extra.filter((id) => id !== razorpayPaymentId);
        if (!refunded?.includes(razorpayPaymentId)) set.refundedExtraPaymentIds = [...(refunded ?? []), razorpayPaymentId];
        return Object.keys(set).length > 0 ? set : null;
    });

// ---------- Settlement ----------

/**
 * Apply a Razorpay payment entity to our payment record (see the file comment for the rules).
 * `entity` must come from a trusted source: a verified webhook, or Razorpay's API.
 * Pass `knownAttempts` when the caller already fetched the order's payments (saves an API call).
 */
export const settleRazorpayPayment = async (
    record: SettleRecord,
    entity: RazorpayPaymentEntity,
    { source, knownAttempts }: { source: SettleSource; knownAttempts?: RazorpayPaymentEntity[] }
): Promise<SettleOutcome> => {
    const ctx = {
        source,
        paymentId: record._id,
        orderId: record.orderId,
        razorpayOrderId: record.razorpayOrderId,
        razorpayPaymentId: entity.id,
        gatewayAmount: entity.amount,
        gatewayCurrency: entity.currency,
        expectedPaise: expectedPaise(record)
    };

    const reason = mismatchReason(record, entity);
    if (reason) {
        log.error('payment.mismatch', { ...ctx, reason });
        // Not one of this order's attempts unless it is on this Razorpay order
        if (reason !== 'order_mismatch') await recordAttempts(record._id, [entity]);
        await db
            .update(payments)
            .set({ errorMessage: `Razorpay payment ${entity.id} rejected: ${reason}` })
            .where(and(eq(payments._id, record._id), ne(payments.status, 'Success')));
        return { kind: 'mismatch', reason };
    }

    let current = entity;
    if (current.status === 'authorized') {
        current = await captureRazorpayPayment(current);
        // The captured entity must still match (it always should; this guards against surprises)
        const after = mismatchReason(record, current);
        if (after) {
            log.error('payment.mismatch', { ...ctx, reason: after, stage: 'after_capture' });
            return { kind: 'mismatch', reason: after };
        }
    }
    if (current.status !== 'captured') {
        await recordAttempts(record._id, [current]);
        return { kind: 'not_captured', gatewayStatus: String(current.status) };
    }

    const result = await markPaymentSucceeded(record._id, { razorpayPaymentId: current.id, method: current.method ?? null });

    // Full attempt history now that the order is settled: failures the webhooks may not have reported
    if (knownAttempts) await recordAttempts(record._id, knownAttempts);
    else await syncAttemptsFromRazorpay(record);
    // Make sure the paying attempt itself is there even if Razorpay couldn't be asked for the list
    await recordAttempts(record._id, [current]);
    const payment = (await loadPayment(db, record._id)) ?? result.payment;

    if (payment.razorpayPaymentId && payment.razorpayPaymentId !== current.id) {
        // The order was already paid by another Razorpay payment: the customer has been charged twice
        await addExtraPayment(record._id, current.id);
        log.error('payment.duplicate_capture', { ...ctx, settledBy: payment.razorpayPaymentId, action: 'refund the extra payment from the Razorpay dashboard' });
        return { kind: 'duplicate_payment', payment, order: result.order };
    }

    if (result.changed) log.info('payment.succeeded', { ...ctx, succeededOnAttempt: payment.succeededOnAttempt, failedAttempts: payment.failedAttempts });
    return { kind: 'succeeded', payment, order: result.order, changed: result.changed };
};

// ---------- Refunds ----------

/** How much of a Razorpay payment has been refunded, or null if nothing (or nothing readable) has. */
export const refundStateOf = (entity: Pick<RazorpayPaymentEntity, 'amount' | 'amount_refunded' | 'refund_status'>) => {
    const refundedPaise = Number(entity.amount_refunded ?? 0);
    if (!Number.isSafeInteger(refundedPaise) || refundedPaise <= 0) return null;
    const paidPaise = Number(entity.amount);
    const full = entity.refund_status === 'full' || (Number.isSafeInteger(paidPaise) && refundedPaise >= paidPaise);
    return { refundedPaise, full };
};

export type RefundOutcome =
    | { kind: 'refunded'; full: boolean; changed: boolean; payment: PaymentRecord; order: OrderRecord | null }
    | { kind: 'extra_payment_refunded'; full: boolean }
    | { kind: 'nothing_refunded' }
    | { kind: 'unknown_payment' }
    | { kind: 'mismatch'; reason: 'order_mismatch' | 'currency_mismatch' };

/**
 * Apply a refunded Razorpay payment to our record. `entity` must come from Razorpay's API (it carries
 * the running total in `amount_refunded`), and must be either the payment that paid the order or one of
 * its extra (duplicate) payments.
 */
export const applyRazorpayRefund = async (record: PaymentRecord, entity: RazorpayPaymentEntity): Promise<RefundOutcome> => {
    const ctx = { paymentId: record._id, orderId: record.orderId, razorpayOrderId: record.razorpayOrderId, razorpayPaymentId: entity.id };
    if (!record.razorpayOrderId || entity.order_id !== record.razorpayOrderId) return { kind: 'mismatch', reason: 'order_mismatch' };
    if (!isStoreCurrency(entity.currency)) return { kind: 'mismatch', reason: 'currency_mismatch' };

    const state = refundStateOf(entity);
    if (!state) return { kind: 'nothing_refunded' };

    if (record.extraPaymentIds?.includes(entity.id) || record.refundedExtraPaymentIds?.includes(entity.id)) {
        // A duplicate payment being given back: once it's whole, it no longer needs a manual refund
        if (state.full) {
            await moveToRefundedExtraPayments(record._id, entity.id);
        }
        log.info('refund.extra_payment', { ...ctx, refundedPaise: state.refundedPaise, full: state.full });
        return { kind: 'extra_payment_refunded', full: state.full };
    }

    if (!record.razorpayPaymentId || entity.id !== record.razorpayPaymentId) return { kind: 'unknown_payment' };

    const result = await markPaymentRefunded(record._id, state);
    if (result.changed) log.info('refund.recorded', { ...ctx, refundedPaise: state.refundedPaise, full: state.full });
    return { kind: 'refunded', full: state.full, ...result };
};
