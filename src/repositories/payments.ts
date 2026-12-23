/**
 * Payments in MySQL: loading payment records with their attempt history (payment_attempts, in `position`
 * order) and the JSON clients have always received (Payment.toJSON(): no gatewayResponse, no attemptsVersion).
 */
import { asc, eq, inArray } from 'drizzle-orm';
import { paymentAttempts, payments, type PaymentAttemptRow, type PaymentRow } from '../db/schema/commerce.js';
import type { Executor } from '../db/tx.js';

/** Every payments column except the legacy raw gateway data, which is never read. */
export const paymentColumns = {
    _id: payments._id,
    orderId: payments.orderId,
    userId: payments.userId,
    razorpayOrderId: payments.razorpayOrderId,
    razorpayPaymentId: payments.razorpayPaymentId,
    paymentProvider: payments.paymentProvider,
    paymentMethod: payments.paymentMethod,
    amount: payments.amount,
    amountPaise: payments.amountPaise,
    currency: payments.currency,
    status: payments.status,
    attemptsVersion: payments.attemptsVersion,
    failedAttempts: payments.failedAttempts,
    succeededOnAttempt: payments.succeededOnAttempt,
    refundedPaise: payments.refundedPaise,
    amountRefunded: payments.amountRefunded,
    lastRefundedAt: payments.lastRefundedAt,
    extraPaymentIds: payments.extraPaymentIds,
    refundedExtraPaymentIds: payments.refundedExtraPaymentIds,
    errorMessage: payments.errorMessage,
    lastReconciledAt: payments.lastReconciledAt,
    createdAt: payments.createdAt,
    updatedAt: payments.updatedAt,
};

/** A payment record as the application uses it (gatewayResponse is never loaded). */
export type PaymentRecord = Omit<PaymentRow, 'gatewayResponse'>;

/** One payment record, or null. `forUpdate` locks the row (inside a transaction). */
export const loadPayment = async (exec: Executor, paymentId: string, { forUpdate = false } = {}): Promise<PaymentRecord | null> => {
    const query = exec.select(paymentColumns).from(payments).where(eq(payments._id, paymentId)).limit(1);
    const [row] = forUpdate ? await query.for('update') : await query;
    return row ?? null;
};

/** The payment record of a Razorpay order (order_…), or null. */
export const loadPaymentByRazorpayOrder = async (exec: Executor, razorpayOrderId: string): Promise<PaymentRecord | null> => {
    const [row] = await exec.select(paymentColumns).from(payments).where(eq(payments.razorpayOrderId, razorpayOrderId)).limit(1);
    return row ?? null;
};

/** The attempt history of these payments, one query, grouped per payment in list order. */
export const loadAttempts = async (exec: Executor, paymentIds: string[]): Promise<Map<string, PaymentAttemptRow[]>> => {
    const byPayment = new Map<string, PaymentAttemptRow[]>();
    if (paymentIds.length === 0) return byPayment;
    const rows = await exec
        .select()
        .from(paymentAttempts)
        .where(inArray(paymentAttempts.paymentId, [...new Set(paymentIds)]))
        .orderBy(asc(paymentAttempts.paymentId), asc(paymentAttempts.position));
    for (const row of rows) {
        const list = byPayment.get(row.paymentId) ?? [];
        list.push(row);
        byPayment.set(row.paymentId, list);
    }
    return byPayment;
};

/** One stored attempt as the old `attempts[]` element. */
export const attemptJson = (a: PaymentAttemptRow) => ({
    attempt: a.attempt ?? null,
    razorpayPaymentId: a.razorpayPaymentId,
    status: a.status,
    method: a.method ?? null,
    amountPaise: a.amountPaise ?? null,
    errorCode: a.errorCode ?? null,
    errorDescription: a.errorDescription ?? null,
    errorReason: a.errorReason ?? null,
    errorSource: a.errorSource ?? null,
    errorStep: a.errorStep ?? null,
    createdAt: a.createdAt ?? null,
    recordedAt: a.recordedAt,
});

const present = <K extends string, V>(key: K, value: V | null | undefined) =>
    (value === null || value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

/**
 * The whole payment record as admins have always received it (Payment.toJSON() with virtuals). `orderId` /
 * `userId` can be replaced with the populated order / user.
 */
export const paymentJson = (
    p: PaymentRecord,
    attempts: PaymentAttemptRow[],
    { order, user }: { order?: unknown; user?: unknown } = {}
) => ({
    _id: p._id,
    orderId: order !== undefined ? order : p.orderId,
    userId: user !== undefined ? user : p.userId,
    ...present('razorpayOrderId', p.razorpayOrderId),
    razorpayPaymentId: p.razorpayPaymentId ?? null,
    paymentProvider: p.paymentProvider,
    paymentMethod: p.paymentMethod ?? null,
    amount: p.amount,
    ...present('amountPaise', p.amountPaise),
    currency: p.currency,
    status: p.status,
    attempts: attempts.map(attemptJson),
    failedAttempts: p.failedAttempts,
    succeededOnAttempt: p.succeededOnAttempt ?? null,
    ...present('refundedPaise', p.refundedPaise),
    ...present('amountRefunded', p.amountRefunded),
    ...present('lastRefundedAt', p.lastRefundedAt),
    ...present('extraPaymentIds', p.extraPaymentIds),
    ...present('refundedExtraPaymentIds', p.refundedExtraPaymentIds),
    errorMessage: p.errorMessage ?? null,
    lastReconciledAt: p.lastReconciledAt ?? null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    id: p._id,
});

/** The fields of a payment that customers may see. */
export const toPublicPayment = (payment: PaymentRecord | null | undefined) => payment ? {
    _id: payment._id,
    orderId: payment.orderId,
    razorpayOrderId: payment.razorpayOrderId ?? null,
    razorpayPaymentId: payment.razorpayPaymentId ?? null,
    paymentMethod: payment.paymentMethod ?? null,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    amountRefunded: payment.amountRefunded ?? 0,
    failedAttempts: payment.failedAttempts,
    succeededOnAttempt: payment.succeededOnAttempt ?? null,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt
} : null;
