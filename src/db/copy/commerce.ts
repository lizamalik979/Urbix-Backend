/**
 * Copy area "commerce": orders (+ lines), payments (+ attempts), webhook events, job locks, rate-limit counters.
 * See framework.ts for the rules. Transforms are pure functions exported for tests (test/copyCommerce.test.ts, test/db/copyCommerce.test.ts).
 *
 * Money is copied exactly as stored: rupee amounts are doubles in both databases (DOUBLE holds every JS number
 * bit for bit) and paise are whole numbers (BIGINT). Nothing is rounded or recomputed.
 *
 * Every field of a document either has a column or is reported: a field no column holds would be lost at the
 * cutover, so it is an 'error' (legacy duplicates of another field, e.g. an order's old `amount` next to
 * `grandTotal`, are left out as 'fixed' when they agree with the field they duplicate).
 */
import { sql } from 'drizzle-orm';
import type { MySqlTable } from 'drizzle-orm/mysql-core';
import type { CopyArea, Check, IssueLog, SourceDocument, SourceDb } from './framework.js';
import { dateOf, fits, idOf, numberOf, placeOf, plainJson, requiredIdOf, textOf, timestampsOf, type Place } from './fields.js';
import { idString, idTimestamp, isValidId, newId } from '../ids.js';
import type { Executor } from '../tx.js';
import {
    orders,
    orderItems,
    payments,
    paymentAttempts,
    webhookEvents,
    type NewOrderRow,
    type NewPaymentRow,
    type WebhookEventSummary,
} from '../schema/commerce.js';
import { jobLocks, rateLimits } from '../schema/infra.js';
import type { OrderFulfillmentStatus, OrderPaymentStatus } from '../../domain/orders.js';
import type { PaymentStatus } from '../../domain/payments.js';
import type { WebhookEventStatus } from '../../domain/webhooks.js';

export type NewOrderItemRow = typeof orderItems.$inferInsert;
export type NewPaymentAttemptRow = typeof paymentAttempts.$inferInsert;
export type NewWebhookEventRow = typeof webhookEvents.$inferInsert;
export type NewJobLockRow = typeof jobLocks.$inferInsert;
export type NewRateLimitRow = typeof rateLimits.$inferInsert;

// The models' enums (kept here as values so this module doesn't load the Mongoose models)
const FULFILLMENT_STATUSES = ['Pending', 'Placed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'] as const satisfies readonly OrderFulfillmentStatus[];
const ORDER_PAYMENT_STATUSES = ['Unpaid', 'Paid', 'Refunded'] as const satisfies readonly OrderPaymentStatus[];
const PAYMENT_STATUSES = ['Initiated', 'Success', 'Failed', 'Refunded'] as const satisfies readonly PaymentStatus[];
const PAYMENT_PROVIDERS = ['Razorpay', 'Stripe', 'COD'] as const;
const CANCELLED_BY = ['system', 'admin'] as const;
const WEBHOOK_STATUSES = ['processing', 'processed', 'ignored', 'rejected', 'failed', 'done'] as const satisfies readonly WebhookEventStatus[];

const INT_MAX = 2147483647;
const INT_MIN = -2147483648;
/** A TEXT column holds 65,535 bytes. */
const TEXT_BYTES = 65535;

// ---------------------------------------------------------------------------------------------------------
// Field helpers (local to this area; see fields.ts for the shared ones)
// ---------------------------------------------------------------------------------------------------------

const absent = (value: unknown): boolean => value === undefined || value === null;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date) && !('_bsontype' in value);

/** Text as stored, for a scalar text field. Numbers / booleans become text (Mongoose's String cast); other shapes are reported. */
const scalarText = (place: Place, field: string, value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return textOf(value);
    place.issues.add('error', place.table, place.at, `${field}: a ${Array.isArray(value) ? 'list' : typeof value} where text was expected`);
    return '';
};

/** Nullable VARCHAR(max): absent stays NULL, '' stays '' (content is kept as stored). */
const optText = (place: Place, field: string, value: unknown, max: number): string | null =>
    absent(value) ? null : fits(place, field, scalarText(place, field, value), max);

/** NOT NULL VARCHAR(max) with a default: absent takes the model's default. */
const textOr = (place: Place, field: string, value: unknown, max: number, fallback: string): string =>
    absent(value) ? fallback : fits(place, field, scalarText(place, field, value), max);

/** NOT NULL VARCHAR(max) without a default: absent is an error. */
const requiredText = (place: Place, field: string, value: unknown, max: number): string => {
    if (absent(value)) {
        place.issues.add('error', place.table, place.at, `${field} is missing`);
        return '';
    }
    return fits(place, field, scalarText(place, field, value), max);
};

/**
 * A unique nullable column (Razorpay order id, idempotency key): absent is NULL, and so is '' (reported as
 * 'fixed'): MySQL would count two '' as duplicates, MongoDB's unique index did too, so '' never meant a value.
 */
const uniqueText = (place: Place, field: string, value: unknown, max: number): string | null => {
    if (absent(value)) return null;
    const text = scalarText(place, field, value);
    if (text === '') {
        place.issues.add('fixed', place.table, place.at, `${field} was '': stored as NULL`);
        return null;
    }
    return fits(place, field, text, max);
};

/** A TEXT column (nullable): absent is NULL; longer than the column's 65,535 bytes is reported. */
const longText = (place: Place, field: string, value: unknown): string | null => {
    if (absent(value)) return null;
    const text = scalarText(place, field, value);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > TEXT_BYTES) place.issues.add('error', place.table, place.at, `${field} is ${bytes} bytes, the column holds ${TEXT_BYTES}`);
    return text;
};

/** A required double (money): absent is an error; never rounded. */
const requiredNumber = (place: Place, field: string, value: unknown): number => {
    if (absent(value) || value === '') {
        place.issues.add('error', place.table, place.at, `${field} is missing`);
        return 0;
    }
    return numberOf(place, field, value, 0);
};

/** An optional double: absent is NULL. */
const optNumber = (place: Place, field: string, value: unknown): number | null => {
    if (absent(value) || value === '') return null;
    const n = numberOf(place, field, value, Number.NaN);
    return Number.isNaN(n) ? null : n;
};

/** A whole number within `min..max` (INT, or BIGINT within JS's safe range); absent gives `fallback`. */
const wholeNumber = <F extends number | null>(place: Place, field: string, value: unknown, fallback: F, min: number, max: number): number | F => {
    if (absent(value) || value === '') return fallback;
    const n = numberOf(place, field, value, Number.NaN);
    if (Number.isNaN(n)) return fallback;
    if (!Number.isInteger(n)) {
        place.issues.add('error', place.table, place.at, `${field}: ${n} is not a whole number`);
        return fallback;
    }
    if (n < min || n > max) {
        place.issues.add('error', place.table, place.at, `${field}: ${n} is outside the column's range`);
        return fallback;
    }
    return n;
};
const int32 = <F extends number | null>(place: Place, field: string, value: unknown, fallback: F) => wholeNumber(place, field, value, fallback, INT_MIN, INT_MAX);
const requiredInt = (place: Place, field: string, value: unknown): number => {
    if (absent(value) || value === '') place.issues.add('error', place.table, place.at, `${field} is missing`);
    return int32(place, field, value, 0);
};
const paise = (place: Place, field: string, value: unknown) => wholeNumber(place, field, value, null, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);

/** A boolean; absent gives the model's default, anything else is reported. */
const boolField = (place: Place, field: string, value: unknown, fallback: boolean): boolean => {
    if (absent(value)) return fallback;
    if (typeof value === 'boolean') return value;
    place.issues.add('error', place.table, place.at, `${field}: ${JSON.stringify(String(value))} is not true / false`);
    return fallback;
};

/** One of the model's enum values; absent gives the model's default, anything else is reported. */
const enumField = <T extends string>(place: Place, field: string, value: unknown, allowed: readonly T[], fallback: T): T => {
    if (absent(value)) return fallback;
    if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
    place.issues.add('error', place.table, place.at, `${field}: ${JSON.stringify(String(value))} is not one of ${allowed.join(', ')}`);
    return fallback;
};

/** A required date (NOT NULL column without a default). */
const requiredDate = (place: Place, field: string, value: unknown): Date => {
    const date = dateOf(place, field, value);
    if (date) return date;
    if (absent(value) || value === '') place.issues.add('error', place.table, place.at, `${field} is missing`);
    return new Date(0);
};

/** Reports every key of `doc` that no column holds (and isn't handled by the caller). */
const unknownKeys = (place: Place, doc: Record<string, unknown>, known: ReadonlySet<string>, prefix = ''): void => {
    for (const key of Object.keys(doc)) {
        if (!known.has(key)) place.issues.add('error', place.table, place.at, `${prefix}${key}: no column holds this field (it would be lost)`);
    }
};

/** A legacy field that only repeats another one: left out ('fixed') when it agrees, reported when it doesn't. */
const redundantField = (place: Place, doc: Record<string, unknown>, field: string, agrees: (value: unknown) => boolean, what: string): void => {
    if (!(field in doc)) return;
    if (agrees(doc[field])) place.issues.add('fixed', place.table, place.at, `legacy ${field} (same as ${what}) not copied`);
    else place.issues.add('error', place.table, place.at, `legacy ${field}: ${JSON.stringify(plainJson(doc[field]))} differs from ${what}, and no column holds it`);
};

/** A JSON list of text (extraPaymentIds); absent is NULL. */
const textList = (place: Place, field: string, value: unknown): string[] | null => {
    if (absent(value)) return null;
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
        place.issues.add('error', place.table, place.at, `${field}: not a list of text`);
        return null;
    }
    return [...value] as string[];
};

/**
 * Unique keys across documents. MariaDB's utf8mb4_bin is a PAD SPACE collation, so 'a' and 'a ' collide in a
 * unique index: keys are compared without trailing spaces, as MySQL will.
 */
export class UniqueKeys {
    private readonly seen = new Map<string, string>();

    constructor(
        private readonly issues: IssueLog,
        private readonly table: string,
        private readonly what: string,
    ) {}

    claim(at: string, value: string | null | undefined): void {
        if (value === null || value === undefined || value === '') return;
        const key = value.replace(/ +$/, '');
        const first = this.seen.get(key);
        if (first !== undefined) this.issues.add('error', this.table, at, `${this.what} ${JSON.stringify(value)} is already used by ${first}`);
        else this.seen.set(key, at);
    }
}

// ---------------------------------------------------------------------------------------------------------
// orders → orders + order_items
// ---------------------------------------------------------------------------------------------------------

const ORDER_FIELDS = new Set([
    '_id', '__v', 'userId', 'razorpayOrderId', 'orderNumber', 'items', 'subTotal', 'taxAmount', 'shippingCost',
    'discountAmount', 'grandTotal', 'shippingAddress', 'fulfillmentStatus', 'paymentStatus', 'coupon', 'idempotencyKey',
    'notes', 'keepCart', 'stockReleased', 'reservationExpiresAt', 'cancelledBy', 'requiresRefund', 'deliveredAt',
    'cancelledAt', 'cancellationReason', 'createdAt', 'updatedAt',
    // Legacy copies of other fields (written by scripts/migrateOrders.ts), checked by redundantField
    'amount', 'status', 'payment',
]);
const ADDRESS_FIELDS = new Set(['firstName', 'lastName', 'email', 'phone', 'street', 'city', 'state', 'zipcode', 'country']);
const ITEM_FIELDS = new Set(['_id', 'productId', 'variantId', 'quantity', 'priceAtTimeOfPurchase', 'name', 'category', 'size', 'image']);

export interface OrderRows {
    order: NewOrderRow;
    items: NewOrderItemRow[];
}

/** One order document → its orders row and its order_items rows (in list order). */
/**
 * stockReleased: a cancelled order from before the field existed had its stock put back by the old code, and
 * MongoDB never restocked such orders again. Copied as false, MySQL's repair pass would restock them a second
 * time, so a missing field on a cancelled order means true (reported as 'fixed').
 */
const stockReleasedOf = (place: Place, value: unknown, fulfillmentStatus: string): boolean => {
    if (value === undefined && fulfillmentStatus === 'Cancelled') {
        place.issues.add('fixed', place.table, place.at, 'stockReleased missing on a cancelled order: true (its stock was already put back)');
        return true;
    }
    return boolField(place, 'stockReleased', value, false);
};

export const transformOrder = (issues: IssueLog, doc: SourceDocument): OrderRows => {
    const place = placeOf(issues, 'orders', doc);
    unknownKeys(place, doc, ORDER_FIELDS);
    const id = requiredIdOf(place, '_id', doc._id);

    const address = doc.shippingAddress;
    let a: Record<string, unknown> = {};
    if (isPlainObject(address)) {
        a = address;
        unknownKeys(place, a, ADDRESS_FIELDS, 'shippingAddress.');
    } else {
        place.issues.add('error', place.table, place.at, absent(address) ? 'shippingAddress is missing' : 'shippingAddress is not an object');
    }

    const fulfillmentStatus = enumField(place, 'fulfillmentStatus', doc.fulfillmentStatus, FULFILLMENT_STATUSES, 'Pending');
    const paymentStatus = enumField(place, 'paymentStatus', doc.paymentStatus, ORDER_PAYMENT_STATUSES, 'Unpaid');
    const grandTotal = requiredNumber(place, 'grandTotal', doc.grandTotal);

    redundantField(place, doc, 'amount', (v) => v === doc.grandTotal, 'grandTotal');
    redundantField(place, doc, 'status', (v) => v === fulfillmentStatus, 'fulfillmentStatus');
    redundantField(place, doc, 'payment', (v) => v === (paymentStatus === 'Paid'), 'paymentStatus');

    let cancelledBy: 'system' | 'admin' | null = null;
    if (!absent(doc.cancelledBy)) cancelledBy = enumField(place, 'cancelledBy', doc.cancelledBy, CANCELLED_BY, 'system');

    const order: NewOrderRow = {
        _id: id,
        userId: requiredIdOf(place, 'userId', doc.userId),
        razorpayOrderId: uniqueText(place, 'razorpayOrderId', doc.razorpayOrderId, 64),
        orderNumber: optText(place, 'orderNumber', doc.orderNumber, 64),
        subTotal: requiredNumber(place, 'subTotal', doc.subTotal),
        taxAmount: numberOf(place, 'taxAmount', doc.taxAmount, 0),
        shippingCost: numberOf(place, 'shippingCost', doc.shippingCost, 0),
        discountAmount: numberOf(place, 'discountAmount', doc.discountAmount, 0),
        grandTotal,
        shipFirstName: requiredText(place, 'shippingAddress.firstName', a.firstName, 60),
        shipLastName: textOr(place, 'shippingAddress.lastName', a.lastName, 60, ''),
        shipEmail: optText(place, 'shippingAddress.email', a.email, 254),
        shipPhone: requiredText(place, 'shippingAddress.phone', a.phone, 20),
        shipStreet: requiredText(place, 'shippingAddress.street', a.street, 200),
        shipCity: requiredText(place, 'shippingAddress.city', a.city, 80),
        shipState: requiredText(place, 'shippingAddress.state', a.state, 80),
        shipZipcode: requiredText(place, 'shippingAddress.zipcode', a.zipcode, 12),
        shipCountry: requiredText(place, 'shippingAddress.country', a.country, 60),
        fulfillmentStatus,
        paymentStatus,
        coupon: textOr(place, 'coupon', doc.coupon, 100, ''),
        idempotencyKey: uniqueText(place, 'idempotencyKey', doc.idempotencyKey, 200),
        notes: textOr(place, 'notes', doc.notes, 500, ''),
        keepCart: boolField(place, 'keepCart', doc.keepCart, false),
        stockReleased: stockReleasedOf(place, doc.stockReleased, fulfillmentStatus),
        reservationExpiresAt: dateOf(place, 'reservationExpiresAt', doc.reservationExpiresAt),
        cancelledBy,
        requiresRefund: boolField(place, 'requiresRefund', doc.requiresRefund, false),
        deliveredAt: dateOf(place, 'deliveredAt', doc.deliveredAt),
        cancelledAt: dateOf(place, 'cancelledAt', doc.cancelledAt),
        cancellationReason: longText(place, 'cancellationReason', doc.cancellationReason),
        ...timestampsOf(place, doc),
    };

    const items: NewOrderItemRow[] = [];
    if (!Array.isArray(doc.items)) {
        place.issues.add('error', place.table, place.at, absent(doc.items) ? 'items is missing' : 'items is not a list');
    } else {
        doc.items.forEach((raw, position) => {
            const itemPlace = placeOf(issues, 'order_items', doc, `items[${position}]`);
            if (!isPlainObject(raw)) {
                itemPlace.issues.add('error', itemPlace.table, itemPlace.at, 'the line is not an object');
                return;
            }
            items.push(transformOrderItem(itemPlace, id, position, raw));
        });
    }
    return { order, items };
};

/** One element of an order's items[] → an order_items row. */
export const transformOrderItem = (place: Place, orderId: string, position: number, item: Record<string, unknown>): NewOrderItemRow => {
    unknownKeys(place, item, ITEM_FIELDS);
    let itemId = idOf(place, '_id', item._id);
    if (itemId === null && absent(item._id)) {
        // Lines written straight to MongoDB by old scripts have no _id; Mongoose would have given them one
        itemId = newId();
        place.issues.add('fixed', place.table, place.at, `line had no _id: given ${itemId}`);
    }

    let image: unknown[] = [];
    if (Array.isArray(item.image)) image = plainJson(item.image) as unknown[];
    else if (!absent(item.image)) place.issues.add('error', place.table, place.at, 'image is not a list');

    let category = 'General';
    if (item.category === null) place.issues.add('fixed', place.table, place.at, "category was null: stored as 'General' (the model's default)");
    else category = textOr(place, 'category', item.category, 200, 'General');

    return {
        _id: itemId ?? '',
        orderId,
        position,
        productId: requiredIdOf(place, 'productId', item.productId),
        variantId: optText(place, 'variantId', item.variantId, 255),
        quantity: requiredInt(place, 'quantity', item.quantity),
        priceAtTimeOfPurchase: requiredNumber(place, 'priceAtTimeOfPurchase', item.priceAtTimeOfPurchase),
        name: optText(place, 'name', item.name, 255),
        category,
        size: optText(place, 'size', item.size, 255),
        image,
    };
};

// ---------------------------------------------------------------------------------------------------------
// payments → payments + payment_attempts
// ---------------------------------------------------------------------------------------------------------

const PAYMENT_FIELDS = new Set([
    '_id', '__v', 'orderId', 'userId', 'razorpayOrderId', 'razorpayPaymentId', 'paymentProvider', 'paymentMethod', 'amount',
    'amountPaise', 'currency', 'status', 'attempts', 'attemptsVersion', 'failedAttempts', 'succeededOnAttempt',
    'refundedPaise', 'amountRefunded', 'lastRefundedAt', 'extraPaymentIds', 'refundedExtraPaymentIds', 'gatewayResponse',
    'errorMessage', 'lastReconciledAt', 'createdAt', 'updatedAt',
    // Legacy (see payment.model.ts toJSON): handled below
    'transactionId', 'gatewayPaymentId',
]);
const ATTEMPT_FIELDS = new Set([
    'attempt', 'razorpayPaymentId', 'status', 'method', 'amountPaise', 'errorCode', 'errorDescription', 'errorReason',
    'errorSource', 'errorStep', 'createdAt', 'recordedAt',
]);

export interface PaymentRows {
    payment: NewPaymentRow;
    attempts: NewPaymentAttemptRow[];
}

/** One payment document → its payments row and its payment_attempts rows (in list order). */
export const transformPayment = (issues: IssueLog, doc: SourceDocument): PaymentRows => {
    const place = placeOf(issues, 'payments', doc);
    unknownKeys(place, doc, PAYMENT_FIELDS);
    const id = requiredIdOf(place, '_id', doc._id);

    // gatewayPaymentId was renamed razorpayPaymentId
    let razorpayPaymentIdSource = doc.razorpayPaymentId;
    if ('gatewayPaymentId' in doc && !absent(doc.gatewayPaymentId)) {
        if (absent(doc.razorpayPaymentId)) {
            razorpayPaymentIdSource = doc.gatewayPaymentId;
            place.issues.add('fixed', place.table, place.at, 'legacy gatewayPaymentId copied as razorpayPaymentId');
        } else {
            redundantField(place, doc, 'gatewayPaymentId', (v) => v === doc.razorpayPaymentId, 'razorpayPaymentId');
        }
    }
    const razorpayPaymentId = optText(place, 'razorpayPaymentId', razorpayPaymentIdSource, 64);
    const razorpayOrderId = uniqueText(place, 'razorpayOrderId', doc.razorpayOrderId, 64);
    // transactionId: made-up ids of former COD / placeholder records (never shown); left out when derivable
    redundantField(
        place,
        doc,
        'transactionId',
        (v) => absent(v) || v === razorpayPaymentId || v === razorpayOrderId || v === `LEGACY-TXN-${idString(doc._id)}`,
        'razorpayPaymentId / razorpayOrderId / LEGACY-TXN-<_id>',
    );

    const timestamps = timestampsOf(place, doc);
    const payment: NewPaymentRow = {
        _id: id,
        orderId: requiredIdOf(place, 'orderId', doc.orderId),
        userId: requiredIdOf(place, 'userId', doc.userId),
        razorpayOrderId,
        razorpayPaymentId,
        paymentProvider: enumField(place, 'paymentProvider', doc.paymentProvider, PAYMENT_PROVIDERS, 'Razorpay'),
        paymentMethod: optText(place, 'paymentMethod', doc.paymentMethod, 50),
        amount: requiredNumber(place, 'amount', doc.amount),
        amountPaise: paise(place, 'amountPaise', doc.amountPaise),
        currency: textOr(place, 'currency', doc.currency, 10, 'INR'),
        status: enumField(place, 'status', doc.status, PAYMENT_STATUSES, 'Initiated'),
        attemptsVersion: int32(place, 'attemptsVersion', doc.attemptsVersion, 0),
        failedAttempts: int32(place, 'failedAttempts', doc.failedAttempts, 0),
        succeededOnAttempt: int32(place, 'succeededOnAttempt', doc.succeededOnAttempt, null),
        refundedPaise: paise(place, 'refundedPaise', doc.refundedPaise),
        amountRefunded: optNumber(place, 'amountRefunded', doc.amountRefunded),
        lastRefundedAt: dateOf(place, 'lastRefundedAt', doc.lastRefundedAt),
        extraPaymentIds: textList(place, 'extraPaymentIds', doc.extraPaymentIds),
        refundedExtraPaymentIds: textList(place, 'refundedExtraPaymentIds', doc.refundedExtraPaymentIds),
        gatewayResponse: absent(doc.gatewayResponse) ? null : plainJson(doc.gatewayResponse),
        errorMessage: longText(place, 'errorMessage', doc.errorMessage),
        lastReconciledAt: dateOf(place, 'lastReconciledAt', doc.lastReconciledAt),
        ...timestamps,
    };

    const attempts: NewPaymentAttemptRow[] = [];
    if (Array.isArray(doc.attempts)) {
        const seen = new UniqueKeys(issues, 'payment_attempts', 'razorpayPaymentId');
        doc.attempts.forEach((raw, position) => {
            const attemptPlace = placeOf(issues, 'payment_attempts', doc, `attempts[${position}]`);
            if (!isPlainObject(raw)) {
                attemptPlace.issues.add('error', attemptPlace.table, attemptPlace.at, 'the attempt is not an object');
                return;
            }
            const row = transformAttempt(attemptPlace, id, position, raw, timestamps.updatedAt);
            seen.claim(attemptPlace.at, row.razorpayPaymentId);
            attempts.push(row);
        });
    } else if (!absent(doc.attempts)) {
        place.issues.add('error', place.table, place.at, 'attempts is not a list');
    }
    return { payment, attempts };
};

/** One element of a payment's attempts[] → a payment_attempts row. */
export const transformAttempt = (
    place: Place,
    paymentId: string,
    position: number,
    a: Record<string, unknown>,
    paymentUpdatedAt: Date,
): NewPaymentAttemptRow => {
    unknownKeys(place, a, ATTEMPT_FIELDS);
    const razorpayPaymentId = requiredText(place, 'razorpayPaymentId', a.razorpayPaymentId, 64);
    if (razorpayPaymentId === '' && !absent(a.razorpayPaymentId)) place.issues.add('error', place.table, place.at, 'razorpayPaymentId is empty');
    const createdAt = dateOf(place, 'createdAt', a.createdAt);
    let recordedAt = dateOf(place, 'recordedAt', a.recordedAt);
    if (!recordedAt && absent(a.recordedAt)) {
        recordedAt = createdAt ?? paymentUpdatedAt;
        place.issues.add('fixed', place.table, place.at, `recordedAt missing: set to the attempt's ${createdAt ? 'createdAt' : "payment's updatedAt"}`);
    }
    return {
        paymentId,
        razorpayPaymentId,
        position,
        attempt: int32(place, 'attempt', a.attempt, null),
        status: requiredText(place, 'status', a.status, 20),
        method: optText(place, 'method', a.method, 50),
        amountPaise: paise(place, 'amountPaise', a.amountPaise),
        errorCode: optText(place, 'errorCode', a.errorCode, 100),
        errorDescription: longText(place, 'errorDescription', a.errorDescription),
        errorReason: optText(place, 'errorReason', a.errorReason, 255),
        errorSource: optText(place, 'errorSource', a.errorSource, 100),
        errorStep: optText(place, 'errorStep', a.errorStep, 100),
        createdAt,
        recordedAt: recordedAt ?? new Date(0),
    };
};

// ---------------------------------------------------------------------------------------------------------
// webhookevents, joblocks, ratelimithits
// ---------------------------------------------------------------------------------------------------------

const WEBHOOK_FIELDS = new Set([
    '_id', '__v', 'provider', 'eventId', 'eventType', 'status', 'outcome', 'attempts', 'lastError', 'payloadHash', 'summary',
    'paymentRecordId', 'orderId', 'receivedAt', 'claimedAt', 'processedAt',
]);
const SUMMARY_DEFAULT: WebhookEventSummary = { razorpayOrderId: null, razorpayPaymentId: null, amountPaise: null, currency: null, gatewayStatus: null };

/** A date the model defaulted to Date.now: when missing, the ID's creation time ('fixed'). */
const dateOrIdTime = (place: Place, field: string, value: unknown, id: string): Date => {
    const date = dateOf(place, field, value);
    if (date) return date;
    if (!absent(value) && value !== '') return new Date(0); // unreadable: already reported
    place.issues.add('fixed', place.table, place.at, `${field} missing: taken from the ID`);
    return isValidId(id) ? idTimestamp(id) : new Date(0);
};

export const transformWebhookEvent = (issues: IssueLog, doc: SourceDocument): NewWebhookEventRow => {
    const place = placeOf(issues, 'webhook_events', doc);
    unknownKeys(place, doc, WEBHOOK_FIELDS);
    const id = requiredIdOf(place, '_id', doc._id);
    let summary: WebhookEventSummary = { ...SUMMARY_DEFAULT };
    if (isPlainObject(doc.summary)) summary = { ...SUMMARY_DEFAULT, ...(plainJson(doc.summary) as Partial<WebhookEventSummary>) };
    else if (!absent(doc.summary)) place.issues.add('error', place.table, place.at, 'summary is not an object');
    const receivedAt = dateOrIdTime(place, 'receivedAt', doc.receivedAt, id);
    return {
        _id: id,
        provider: requiredText(place, 'provider', doc.provider, 20),
        eventId: requiredText(place, 'eventId', doc.eventId, 128),
        eventType: textOr(place, 'eventType', doc.eventType, 100, ''),
        status: enumField(place, 'status', doc.status, WEBHOOK_STATUSES, 'processing'),
        outcome: optText(place, 'outcome', doc.outcome, 100),
        attempts: int32(place, 'attempts', doc.attempts, 1),
        lastError: longText(place, 'lastError', doc.lastError),
        payloadHash: optText(place, 'payloadHash', doc.payloadHash, 128),
        summary,
        paymentRecordId: idOf(place, 'paymentRecordId', doc.paymentRecordId),
        orderId: idOf(place, 'orderId', doc.orderId),
        receivedAt,
        claimedAt: dateOrIdTime(place, 'claimedAt', doc.claimedAt, id),
        processedAt: dateOf(place, 'processedAt', doc.processedAt),
    };
};

/** A text `_id` (job name, rate-limit key), kept exactly. */
const textKey = (place: Place, value: unknown, max: number): string => {
    if (typeof value !== 'string' || value === '') {
        place.issues.add('error', place.table, place.at, `_id: ${JSON.stringify(String(value))} is not a text key`);
        return '';
    }
    return fits(place, '_id', value, max);
};

const textPlace = (issues: IssueLog, table: string, doc: SourceDocument): Place => ({ issues, table, at: textOf(doc._id) || String(doc._id) });

export const transformJobLock = (issues: IssueLog, doc: SourceDocument): NewJobLockRow => {
    const place = textPlace(issues, 'job_locks', doc);
    unknownKeys(place, doc, new Set(['_id', '__v', 'owner', 'lockedUntil', 'acquiredAt']));
    return {
        name: textKey(place, doc._id, 100),
        owner: requiredText(place, 'owner', doc.owner, 100),
        lockedUntil: requiredDate(place, 'lockedUntil', doc.lockedUntil),
        acquiredAt: requiredDate(place, 'acquiredAt', doc.acquiredAt),
    };
};

export const transformRateLimit = (issues: IssueLog, doc: SourceDocument): NewRateLimitRow => {
    const place = textPlace(issues, 'rate_limits', doc);
    unknownKeys(place, doc, new Set(['_id', '__v', 'hits', 'resetTime']));
    return {
        key: textKey(place, doc._id, 255),
        hits: int32(place, 'hits', doc.hits, 0),
        resetTime: requiredDate(place, 'resetTime', doc.resetTime),
    };
};

// ---------------------------------------------------------------------------------------------------------
// verify: MongoDB's numbers against MySQL's
// ---------------------------------------------------------------------------------------------------------

const rowsOf = async <T>(exec: Executor, query: ReturnType<typeof sql>): Promise<T[]> =>
    ((await exec.execute(query)) as unknown as [T[]])[0];

/** Money sums compared to the paise (see verify). */
const paiseText = (n: number): string => (Object.is(n, -0) ? 0 : n).toFixed(2);

const num = (v: unknown, fallback: number): number => (absent(v) || v === '' ? fallback : Number(v));
const bigOf = (v: unknown): bigint => (absent(v) || v === '' ? 0n : BigInt(Number(v)));

/** "a b c" → equal when every value is identical (numbers compared exactly, null = null). */
const sameValues = (a: readonly unknown[], b: readonly unknown[]): boolean =>
    a.length === b.length && a.every((v, i) => (v === null || v === undefined ? b[i] === null || b[i] === undefined : Number(v) === Number(b[i]) && b[i] !== null));

/** Rows whose listed values differ between MongoDB (`expected`) and MySQL (`actual`), plus rows on one side only. */
const differingRows = (expected: Map<string, unknown[]>, actual: Map<string, unknown[]>): number => {
    let differing = 0;
    for (const [key, values] of expected) {
        const got = actual.get(key);
        if (!got || !sameValues(values, got)) differing++;
    }
    for (const key of actual.keys()) if (!expected.has(key)) differing++;
    return differing;
};

const countChecks = (label: string, expected: Map<string, number>, actual: Array<{ k: string; n: unknown }>): Check[] => {
    const got = new Map(actual.map((r) => [String(r.k), Number(r.n)]));
    const keys = [...new Set([...expected.keys(), ...got.keys()])].sort();
    return keys.map((k) => ({ name: `${label}=${k}`, expected: expected.get(k) ?? 0, actual: got.get(k) ?? 0 }));
};

const tally = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
};

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * The checks: row counts and content totals computed from the MongoDB documents, against MySQL.
 *
 * Money sums: a SQL SUM over DOUBLE adds in an order of its choosing, and floating-point addition depends on the
 * order, so the last bits of the two sums can differ even when every value is identical. The sums are therefore
 * compared rounded to the paise (2 decimals), which is the unit money is meaningful in (stored values are
 * rupees with at most paise, so the true sums sit far from a rounding boundary). Paise columns and quantities are
 * whole numbers: their sums are compared exactly (SQL's DECIMAL sum against a BigInt sum). On top of the sums,
 * every money value is compared row by row, exactly ("… money values differing", expected 0), so a difference
 * smaller than a paisa would still show.
 */
export const verifyCommerce = async (source: SourceDb, exec: Executor): Promise<Check[]> => {
    let orderCount = 0;
    let itemCount = 0;
    let grandTotal = 0;
    let subTotal = 0;
    let quantity = 0n;
    const orderPaymentStatus = new Map<string, number>();
    const orderFulfillment = new Map<string, number>();
    const orderMoney = new Map<string, unknown[]>();
    const itemMoney = new Map<string, unknown[]>();
    for await (const doc of source.documents('orders')) {
        orderCount++;
        const id = idString(doc._id) ?? '';
        grandTotal += num(doc.grandTotal, 0);
        subTotal += num(doc.subTotal, 0);
        tally(orderPaymentStatus, String(doc.paymentStatus ?? 'Unpaid'));
        tally(orderFulfillment, String(doc.fulfillmentStatus ?? 'Pending'));
        orderMoney.set(id, [num(doc.subTotal, 0), num(doc.taxAmount, 0), num(doc.shippingCost, 0), num(doc.discountAmount, 0), num(doc.grandTotal, 0)]);
        asList(doc.items).forEach((item, position) => {
            const it = (item ?? {}) as Record<string, unknown>;
            itemCount++;
            quantity += bigOf(it.quantity);
            itemMoney.set(`${id} ${position}`, [num(it.quantity, 0), num(it.priceAtTimeOfPurchase, 0)]);
        });
    }

    let paymentCount = 0;
    let attemptCount = 0;
    let amount = 0;
    let amountPaise = 0n;
    let refundedPaise = 0n;
    const paymentStatus = new Map<string, number>();
    const paymentMoney = new Map<string, unknown[]>();
    const attemptMoney = new Map<string, unknown[]>();
    for await (const doc of source.documents('payments')) {
        paymentCount++;
        const id = idString(doc._id) ?? '';
        amount += num(doc.amount, 0);
        amountPaise += bigOf(doc.amountPaise);
        refundedPaise += bigOf(doc.refundedPaise);
        tally(paymentStatus, String(doc.status ?? 'Initiated'));
        const opt = (v: unknown) => (absent(v) || v === '' ? null : Number(v));
        paymentMoney.set(id, [num(doc.amount, 0), opt(doc.amountPaise), opt(doc.refundedPaise), opt(doc.amountRefunded)]);
        asList(doc.attempts).forEach((attempt, position) => {
            const a = (attempt ?? {}) as Record<string, unknown>;
            attemptCount++;
            attemptMoney.set(`${id} ${position}`, [opt(a.amountPaise)]);
        });
    }

    const checks: Check[] = [];
    const tableCount = async (table: MySqlTable, name: string, expected: number) => {
        const [row] = await rowsOf<{ n: unknown }>(exec, sql`SELECT COUNT(*) AS n FROM ${table}`);
        checks.push({ name: `${name} rows (from MongoDB)`, expected, actual: Number(row.n) });
    };
    await tableCount(orders, 'orders', orderCount);
    await tableCount(orderItems, 'order_items', itemCount);
    await tableCount(payments, 'payments', paymentCount);
    await tableCount(paymentAttempts, 'payment_attempts', attemptCount);
    await tableCount(webhookEvents, 'webhook_events', await source.count('webhookevents'));
    await tableCount(jobLocks, 'job_locks', await source.count('joblocks'));
    await tableCount(rateLimits, 'rate_limits', await source.count('ratelimithits'));

    const [o] = await rowsOf<{ g: unknown; s: unknown }>(exec, sql`SELECT SUM(grand_total) AS g, SUM(sub_total) AS s FROM orders`);
    checks.push({ name: 'orders SUM(grand_total), to the paise', expected: paiseText(grandTotal), actual: paiseText(Number(o.g ?? 0)) });
    checks.push({ name: 'orders SUM(sub_total), to the paise', expected: paiseText(subTotal), actual: paiseText(Number(o.s ?? 0)) });
    const [i] = await rowsOf<{ q: unknown }>(exec, sql`SELECT CAST(COALESCE(SUM(quantity), 0) AS CHAR) AS q FROM order_items`);
    checks.push({ name: 'order_items SUM(quantity)', expected: quantity.toString(), actual: String(i.q) });
    const [p] = await rowsOf<{ a: unknown; ap: unknown; rp: unknown }>(
        exec,
        sql`SELECT SUM(amount) AS a, CAST(COALESCE(SUM(amount_paise), 0) AS CHAR) AS ap, CAST(COALESCE(SUM(refunded_paise), 0) AS CHAR) AS rp FROM payments`,
    );
    checks.push({ name: 'payments SUM(amount), to the paise', expected: paiseText(amount), actual: paiseText(Number(p.a ?? 0)) });
    checks.push({ name: 'payments SUM(amount_paise)', expected: amountPaise.toString(), actual: String(p.ap) });
    checks.push({ name: 'payments SUM(refunded_paise)', expected: refundedPaise.toString(), actual: String(p.rp) });

    checks.push(...countChecks('orders payment_status', orderPaymentStatus, await rowsOf(exec, sql`SELECT payment_status AS k, COUNT(*) AS n FROM orders GROUP BY payment_status`)));
    checks.push(...countChecks('orders fulfillment_status', orderFulfillment, await rowsOf(exec, sql`SELECT fulfillment_status AS k, COUNT(*) AS n FROM orders GROUP BY fulfillment_status`)));
    checks.push(...countChecks('payments status', paymentStatus, await rowsOf(exec, sql`SELECT status AS k, COUNT(*) AS n FROM payments GROUP BY status`)));

    const byKey = <T extends Record<string, unknown>>(rows: T[], key: (r: T) => string, values: (r: T) => unknown[]) =>
        new Map(rows.map((r) => [key(r), values(r)]));
    type OrderMoneyRow = { id: string; sub_total: unknown; tax_amount: unknown; shipping_cost: unknown; discount_amount: unknown; grand_total: unknown };
    const sqlOrders = await rowsOf<OrderMoneyRow>(exec, sql`SELECT id, sub_total, tax_amount, shipping_cost, discount_amount, grand_total FROM orders`);
    checks.push({
        name: 'orders money values differing from MongoDB',
        expected: 0,
        actual: differingRows(orderMoney, byKey(sqlOrders, (r) => r.id, (r) => [r.sub_total, r.tax_amount, r.shipping_cost, r.discount_amount, r.grand_total])),
    });
    type ItemMoneyRow = { order_id: string; position: unknown; quantity: unknown; price: unknown };
    const sqlItems = await rowsOf<ItemMoneyRow>(exec, sql`SELECT order_id, position, quantity, price_at_time_of_purchase AS price FROM order_items`);
    checks.push({
        name: 'order_items quantities / prices differing from MongoDB',
        expected: 0,
        actual: differingRows(itemMoney, byKey(sqlItems, (r) => `${r.order_id} ${Number(r.position)}`, (r) => [r.quantity, r.price])),
    });
    type PaymentMoneyRow = { id: string; amount: unknown; amount_paise: unknown; refunded_paise: unknown; amount_refunded: unknown };
    const sqlPayments = await rowsOf<PaymentMoneyRow>(exec, sql`SELECT id, amount, amount_paise, refunded_paise, amount_refunded FROM payments`);
    checks.push({
        name: 'payments money values differing from MongoDB',
        expected: 0,
        actual: differingRows(paymentMoney, byKey(sqlPayments, (r) => r.id, (r) => [r.amount, r.amount_paise, r.refunded_paise, r.amount_refunded])),
    });
    type AttemptMoneyRow = { payment_id: string; position: unknown; amount_paise: unknown };
    const sqlAttempts = await rowsOf<AttemptMoneyRow>(exec, sql`SELECT payment_id, position, amount_paise FROM payment_attempts`);
    checks.push({
        name: 'payment_attempts amounts differing from MongoDB',
        expected: 0,
        actual: differingRows(attemptMoney, byKey(sqlAttempts, (r) => `${r.payment_id} ${Number(r.position)}`, (r) => [r.amount_paise])),
    });
    return checks;
};

// ---------------------------------------------------------------------------------------------------------
// The area
// ---------------------------------------------------------------------------------------------------------

export const commerceArea: CopyArea = {
    name: 'commerce',
    tables: [orders, orderItems, payments, paymentAttempts, webhookEvents, jobLocks, rateLimits],
    collections: ['orders', 'payments', 'webhookevents', 'joblocks', 'ratelimithits'],

    async copy({ source, writer, issues }) {
        const orderIds = new UniqueKeys(issues, 'orders', 'id');
        const orderRazorpayIds = new UniqueKeys(issues, 'orders', 'razorpayOrderId');
        const idempotencyKeys = new UniqueKeys(issues, 'orders', 'idempotencyKey');
        const itemIds = new UniqueKeys(issues, 'order_items', 'line id');
        for await (const doc of source.documents('orders')) {
            const { order, items } = transformOrder(issues, doc);
            const at = order._id ?? '';
            orderIds.claim(at, order._id);
            orderRazorpayIds.claim(at, order.razorpayOrderId);
            idempotencyKeys.claim(at, order.idempotencyKey);
            await writer.add(orders, order);
            for (const item of items) {
                itemIds.claim(`${at} items[${item.position}]`, item._id);
                await writer.add(orderItems, item);
            }
        }

        const paymentIds = new UniqueKeys(issues, 'payments', 'id');
        const paymentRazorpayIds = new UniqueKeys(issues, 'payments', 'razorpayOrderId');
        for await (const doc of source.documents('payments')) {
            const { payment, attempts } = transformPayment(issues, doc);
            const at = payment._id ?? '';
            paymentIds.claim(at, payment._id);
            paymentRazorpayIds.claim(at, payment.razorpayOrderId);
            await writer.add(payments, payment);
            await writer.addAll(paymentAttempts, attempts);
        }

        const webhookIds = new UniqueKeys(issues, 'webhook_events', 'id');
        const webhookKeys = new UniqueKeys(issues, 'webhook_events', 'provider + eventId');
        for await (const doc of source.documents('webhookevents')) {
            const row = transformWebhookEvent(issues, doc);
            webhookIds.claim(row._id ?? '', row._id);
            // The two columns form one key; padding is per column
            webhookKeys.claim(row._id ?? '', `${row.provider.replace(/ +$/, '')}\u0000${row.eventId}`);
            await writer.add(webhookEvents, row);
        }

        const lockNames = new UniqueKeys(issues, 'job_locks', 'name');
        for await (const doc of source.documents('joblocks')) {
            const row = transformJobLock(issues, doc);
            lockNames.claim(row.name, row.name);
            await writer.add(jobLocks, row);
        }

        const limitKeys = new UniqueKeys(issues, 'rate_limits', 'key');
        for await (const doc of source.documents('ratelimithits')) {
            const row = transformRateLimit(issues, doc);
            limitKeys.claim(row.key, row.key);
            await writer.add(rateLimits, row);
        }
    },

    verify: ({ source, exec }) => verifyCommerce(source, exec),
};
