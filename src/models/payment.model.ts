import mongoose, { type HydratedDocumentFromSchema } from 'mongoose';
import { CURRENCY } from '../utils/money.js';

/**
 * Payment Schema - Financial Ledger, one record per Razorpay order.
 *
 * The only identifiers are Razorpay's own: `razorpayOrderId` (order_…, created at checkout) and
 * `razorpayPaymentId` (pay_…, the payment that settled it). The backend never makes up transaction ids.
 *
 * Every payment attempt the customer makes on the Razorpay order is kept in `attempts`, with Razorpay's
 * failure reason. `failedAttempts` counts the failures and `succeededOnAttempt` says which attempt
 * (1-based, in the order they were made) paid the order. Both are recomputed from `attempts` on every
 * change (see recordAttempts in services/razorpay.ts).
 *
 * `amountPaise` (integer) is the authoritative amount sent to and checked against Razorpay;
 * `amount` is the same value in rupees for display and reports.
 */

/**
 * Status of the payment record:
 *   Initiated  waiting for payment (failed attempts don't change this; the customer can retry)
 *   Success    paid (captured on Razorpay)
 *   Failed     the order was cancelled or its payment window expired unpaid
 *   Refunded   the whole amount was refunded (refund.processed webhook). A partial refund leaves the
 *              record Success with `refundedPaise` set.
 */
export const PAYMENT_STATUSES = ['Initiated', 'Success', 'Failed', 'Refunded'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const ATTEMPT_STATUSES = ['created', 'authorized', 'captured', 'failed', 'refunded'] as const;

const attemptSchema = new mongoose.Schema(
    {
        attempt: { type: Number, default: null },          // 1-based, by creation time
        razorpayPaymentId: { type: String, required: true },
        status: { type: String, required: true },          // Razorpay's payment status
        method: { type: String, default: null },           // upi, card, netbanking, wallet, ...
        amountPaise: { type: Number, default: null },
        // Razorpay's failure details (null unless the attempt failed)
        errorCode: { type: String, default: null },
        errorDescription: { type: String, default: null },
        errorReason: { type: String, default: null },
        errorSource: { type: String, default: null },
        errorStep: { type: String, default: null },
        createdAt: { type: Date, default: null },          // when the customer made the attempt (Razorpay's time)
        recordedAt: { type: Date, default: Date.now }
    },
    { _id: false }
);

const paymentSchema = new mongoose.Schema(
    {
        orderId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Order',
            required: [true, 'Order reference (orderId) is required'],
            index: true
        },
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'User reference (userId) is required'],
            index: true
        },
        // Razorpay order id (order_…). Records from before Razorpay-only checkout may not have one.
        razorpayOrderId: {
            type: String,
            trim: true
        },
        // Razorpay payment id (pay_…) that paid this order; null until then
        razorpayPaymentId: {
            type: String,
            trim: true,
            default: null
        },
        // Always Razorpay for new records; 'Stripe' / 'COD' only on older records
        paymentProvider: {
            type: String,
            enum: {
                values: ['Razorpay', 'Stripe', 'COD'],
                message: '{VALUE} is not a supported payment provider'
            },
            default: 'Razorpay',
            index: true
        },
        // How the customer paid, as Razorpay reports it (upi, card, netbanking, wallet, ...); null until paid.
        // Older records hold UPI / Credit_Card / NetBanking / Cash.
        paymentMethod: {
            type: String,
            default: null
        },
        amount: {
            type: Number,
            required: [true, 'Payment amount is required'],
            min: [0, 'Amount must be greater than or equal to 0']
        },
        // Records created before this field existed don't have it; see expectedPaise() in utils/money.ts
        amountPaise: {
            type: Number,
            min: [0, 'Amount must be greater than or equal to 0'],
            validate: {
                validator: (v: unknown) => v === null || v === undefined || Number.isSafeInteger(v),
                message: 'amountPaise must be a whole number of paise'
            }
        },
        currency: {
            type: String,
            required: [true, 'Currency is required'],
            uppercase: true,
            trim: true,
            default: CURRENCY
        },
        // See PAYMENT_STATUSES
        status: {
            type: String,
            required: true,
            enum: {
                values: PAYMENT_STATUSES,
                message: '{VALUE} is not a valid payment status'
            },
            default: 'Initiated',
            index: true
        },
        attempts: {
            type: [attemptSchema],
            default: []
        },
        // Incremented on every change to `attempts` (optimistic concurrency for the summary fields)
        attemptsVersion: {
            type: Number,
            default: 0,
            select: false
        },
        failedAttempts: {
            type: Number,
            default: 0
        },
        // Which attempt (1-based) paid the order; null while unpaid
        succeededOnAttempt: {
            type: Number,
            default: null
        },
        // Total refunded on `razorpayPaymentId` so far, as Razorpay reports it (refund.processed webhook).
        // `amountRefunded` is the same value in rupees. Both stay unset until the first refund.
        refundedPaise: {
            type: Number,
            min: [0, 'Refunded amount must be greater than or equal to 0'],
            validate: {
                validator: (v: unknown) => v === null || v === undefined || Number.isSafeInteger(v),
                message: 'refundedPaise must be a whole number of paise'
            }
        },
        amountRefunded: {
            type: Number,
            min: [0, 'Refunded amount must be greater than or equal to 0']
        },
        lastRefundedAt: {
            type: Date
        },
        // Extra captured payments on an already-paid Razorpay order (the customer paid twice). Each one
        // must be refunded by hand from the Razorpay dashboard.
        extraPaymentIds: {
            type: [String],
            default: undefined
        },
        // Extra payments from extraPaymentIds that have since been fully refunded (moved here by the
        // refund.processed webhook)
        refundedExtraPaymentIds: {
            type: [String],
            default: undefined
        },
        // Legacy raw gateway data on older records. Never written now, never selected, never serialized.
        gatewayResponse: {
            type: mongoose.Schema.Types.Mixed,
            select: false
        },
        // Last failure reason (from the most recent failed attempt), or why the order was cancelled
        errorMessage: {
            type: String,
            default: null
        },
        lastReconciledAt: {
            type: Date,
            default: null
        }
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true }
    }
);

// Internal / legacy fields never leave the server, even when a query selected them
paymentSchema.set('toJSON', {
    virtuals: true,
    transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.gatewayResponse;
        delete ret.attemptsVersion;
        delete ret.transactionId;      // made-up ids of the former COD / placeholder records
        delete ret.gatewayPaymentId;   // renamed to razorpayPaymentId
        return ret;
    }
});

// Lists sort newest first with _id as the tiebreaker, so these indexes end with _id too. They supersede the
// same indexes without _id, which can be dropped once these exist.
paymentSchema.index({ createdAt: -1, _id: -1 });
paymentSchema.index({ orderId: 1, createdAt: -1, _id: -1 });
paymentSchema.index({ userId: 1, createdAt: -1, _id: -1 });
paymentSchema.index({ status: 1, createdAt: -1, _id: -1 });
paymentSchema.index({ paymentProvider: 1, status: 1 });
paymentSchema.index({ razorpayOrderId: 1 }, { unique: true, partialFilterExpression: { razorpayOrderId: { $type: 'string' } } });
paymentSchema.index({ razorpayPaymentId: 1 }, { partialFilterExpression: { razorpayPaymentId: { $type: 'string' } } });
// Reconciliation: open payments, least recently checked first
paymentSchema.index({ status: 1, lastReconciledAt: 1 });

export const Payment = mongoose.model('Payment', paymentSchema);
export type PaymentDocument = HydratedDocumentFromSchema<typeof paymentSchema>;

/** The fields of a payment that customers may see. */
export const toPublicPayment = (payment: PaymentDocument | null | undefined) => payment ? {
    _id: payment._id,
    orderId: payment.orderId,
    razorpayOrderId: payment.razorpayOrderId ?? null,
    razorpayPaymentId: payment.razorpayPaymentId ?? null,
    paymentMethod: payment.paymentMethod,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    amountRefunded: payment.amountRefunded ?? 0,
    failedAttempts: payment.failedAttempts,
    succeededOnAttempt: payment.succeededOnAttempt,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt
} : null;
