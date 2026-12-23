/**
 * Carts, orders, payments, webhook events (was the cartData field on User, order / payment / webhookEvent
 * .model.ts). Owner: commerce area.
 */
import { bigint, boolean, double, foreignKey, index, int, mysqlTable, primaryKey, text, uniqueIndex, varchar } from 'drizzle-orm/mysql-core';
import type { OrderFulfillmentStatus, OrderPaymentStatus } from '../../domain/orders.js';
import type { PaymentStatus } from '../../domain/payments.js';
import type { WebhookEventStatus } from '../../domain/webhooks.js';
import { binaryVarchar, idColumn, jsonColumn, timestamp, timestampColumns } from '../columns.js';
import { newId } from '../ids.js';
import { users } from './users.js';

/**
 * One cart line: `quantity` of `productId` in the variant / size `label`. The API still returns the cart as
 * `{ [productId]: { [label]: quantity } }` (cartData), in the order lines were first added (`seq`).
 */
export const cartItems = mysqlTable(
    'cart_items',
    {
        seq: bigint('seq', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
        userId: idColumn('user_id').notNull(),
        // Cart keys were free text in MongoDB; normally a product id
        productId: binaryVarchar('product_id', { length: 64 }).notNull(),
        label: binaryVarchar('label', { length: 255 }).notNull(),
        quantity: int('quantity').notNull(),
    },
    (t) => [
        uniqueIndex('uniq_cart_items_line').on(t.userId, t.productId, t.label),
        index('idx_cart_items_product').on(t.productId),
        foreignKey({ name: 'fk_cart_items_user', columns: [t.userId], foreignColumns: [users._id] }).onDelete('cascade'),
    ],
);

export const orders = mysqlTable(
    'orders',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        userId: idColumn('user_id').notNull(),
        // Razorpay's order id (order_…), the order's reference; absent on orders from before Razorpay-only checkout
        razorpayOrderId: binaryVarchar('razorpay_order_id', { length: 64 }),
        // Legacy ORD-<date>-<random> number of older orders (uppercase)
        orderNumber: varchar('order_number', { length: 64 }),
        subTotal: double('sub_total').notNull(),
        taxAmount: double('tax_amount').notNull().default(0),
        shippingCost: double('shipping_cost').notNull().default(0),
        discountAmount: double('discount_amount').notNull().default(0),
        grandTotal: double('grand_total').notNull(),
        // shippingAddress
        shipFirstName: varchar('ship_first_name', { length: 60 }).notNull(),
        shipLastName: varchar('ship_last_name', { length: 60 }).notNull().default(''),
        shipEmail: varchar('ship_email', { length: 254 }),
        shipPhone: varchar('ship_phone', { length: 20 }).notNull(),
        shipStreet: varchar('ship_street', { length: 200 }).notNull(),
        shipCity: varchar('ship_city', { length: 80 }).notNull(),
        shipState: varchar('ship_state', { length: 80 }).notNull(),
        shipZipcode: varchar('ship_zipcode', { length: 12 }).notNull(),
        shipCountry: varchar('ship_country', { length: 60 }).notNull(),
        fulfillmentStatus: varchar('fulfillment_status', { length: 20 }).$type<OrderFulfillmentStatus>().notNull().default('Pending'),
        paymentStatus: varchar('payment_status', { length: 20 }).$type<OrderPaymentStatus>().notNull().default('Unpaid'),
        coupon: varchar('coupon', { length: 100 }).notNull().default(''),
        // "<userId>:<client key>", never sent to clients
        idempotencyKey: binaryVarchar('idempotency_key', { length: 200 }),
        notes: varchar('notes', { length: 500 }).notNull().default(''),
        keepCart: boolean('keep_cart').notNull().default(false),
        stockReleased: boolean('stock_released').notNull().default(false),
        reservationExpiresAt: timestamp('reservation_expires_at'),
        cancelledBy: varchar('cancelled_by', { length: 10 }).$type<'system' | 'admin' | null>(),
        requiresRefund: boolean('requires_refund').notNull().default(false),
        deliveredAt: timestamp('delivered_at'),
        cancelledAt: timestamp('cancelled_at'),
        cancellationReason: text('cancellation_reason'),
        ...timestampColumns(),
    },
    (t) => [
        uniqueIndex('uniq_orders_razorpay_order_id').on(t.razorpayOrderId),
        uniqueIndex('uniq_orders_idempotency_key').on(t.idempotencyKey),
        index('idx_orders_order_number').on(t.orderNumber),
        index('idx_orders_created').on(t.createdAt, t._id),
        index('idx_orders_user_created').on(t.userId, t.createdAt, t._id),
        index('idx_orders_fulfillment_created').on(t.fulfillmentStatus, t.createdAt, t._id),
        index('idx_orders_payment_created').on(t.paymentStatus, t.createdAt, t._id),
        // Reservation sweeper: unpaid, pending orders past their payment window
        index('idx_orders_reservation').on(t.paymentStatus, t.fulfillmentStatus, t.reservationExpiresAt),
    ],
);

/** Order lines (items[] in the old model, each with its own id), in list order. */
export const orderItems = mysqlTable(
    'order_items',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        orderId: idColumn('order_id').notNull(),
        position: int('position').notNull(),
        productId: idColumn('product_id').notNull(),
        variantId: varchar('variant_id', { length: 255 }),
        quantity: int('quantity').notNull(),
        priceAtTimeOfPurchase: double('price_at_time_of_purchase').notNull(),
        // Snapshot of the product as it was bought
        name: varchar('name', { length: 255 }),
        category: varchar('category', { length: 200 }).notNull().default('General'),
        size: varchar('size', { length: 255 }),
        image: jsonColumn<unknown[]>()('image').notNull().$default(() => []),
    },
    (t) => [
        index('idx_order_items_order').on(t.orderId, t.position),
        index('idx_order_items_product').on(t.productId),
        foreignKey({ name: 'fk_order_items_order', columns: [t.orderId], foreignColumns: [orders._id] }).onDelete('cascade'),
    ],
);

export const payments = mysqlTable(
    'payments',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        orderId: idColumn('order_id').notNull(),
        userId: idColumn('user_id').notNull(),
        razorpayOrderId: binaryVarchar('razorpay_order_id', { length: 64 }),
        razorpayPaymentId: binaryVarchar('razorpay_payment_id', { length: 64 }),
        paymentProvider: varchar('payment_provider', { length: 20 }).$type<'Razorpay' | 'Stripe' | 'COD'>().notNull().default('Razorpay'),
        paymentMethod: varchar('payment_method', { length: 50 }),
        amount: double('amount').notNull(),
        // Authoritative amount sent to and checked against Razorpay; absent on records from before it existed
        amountPaise: bigint('amount_paise', { mode: 'number' }),
        currency: varchar('currency', { length: 10 }).notNull().default('INR'),
        status: varchar('status', { length: 20 }).$type<PaymentStatus>().notNull().default('Initiated'),
        // Bumped on every change to the attempts (optimistic concurrency in the old code; never sent to clients)
        attemptsVersion: int('attempts_version').notNull().default(0),
        failedAttempts: int('failed_attempts').notNull().default(0),
        succeededOnAttempt: int('succeeded_on_attempt'),
        refundedPaise: bigint('refunded_paise', { mode: 'number' }),
        amountRefunded: double('amount_refunded'),
        lastRefundedAt: timestamp('last_refunded_at'),
        // Extra captured payments on an already-paid order, to refund by hand; and those since refunded
        extraPaymentIds: jsonColumn<string[]>()('extra_payment_ids'),
        refundedExtraPaymentIds: jsonColumn<string[]>()('refunded_extra_payment_ids'),
        // Legacy raw gateway data on older records: never written, never selected for clients
        gatewayResponse: jsonColumn<unknown>()('gateway_response'),
        errorMessage: text('error_message'),
        lastReconciledAt: timestamp('last_reconciled_at'),
        ...timestampColumns(),
    },
    (t) => [
        uniqueIndex('uniq_payments_razorpay_order_id').on(t.razorpayOrderId),
        index('idx_payments_razorpay_payment_id').on(t.razorpayPaymentId),
        index('idx_payments_created').on(t.createdAt, t._id),
        index('idx_payments_order_created').on(t.orderId, t.createdAt, t._id),
        index('idx_payments_user_created').on(t.userId, t.createdAt, t._id),
        index('idx_payments_status_created').on(t.status, t.createdAt, t._id),
        index('idx_payments_provider_status').on(t.paymentProvider, t.status),
        // Reconciliation: open payments, least recently checked first
        index('idx_payments_status_reconciled').on(t.status, t.lastReconciledAt),
    ],
);

/** Every payment attempt on a payment's Razorpay order (attempts[] in the old model), in list order. */
export const paymentAttempts = mysqlTable(
    'payment_attempts',
    {
        paymentId: idColumn('payment_id').notNull(),
        razorpayPaymentId: binaryVarchar('razorpay_payment_id', { length: 64 }).notNull(),
        position: int('position').notNull(),
        attempt: int('attempt'),
        status: varchar('status', { length: 20 }).notNull(),
        method: varchar('method', { length: 50 }),
        amountPaise: bigint('amount_paise', { mode: 'number' }),
        errorCode: varchar('error_code', { length: 100 }),
        errorDescription: text('error_description'),
        errorReason: varchar('error_reason', { length: 255 }),
        errorSource: varchar('error_source', { length: 100 }),
        errorStep: varchar('error_step', { length: 100 }),
        // When the customer made the attempt (Razorpay's time)
        createdAt: timestamp('created_at'),
        recordedAt: timestamp('recorded_at').notNull().$defaultFn(() => new Date()),
    },
    (t) => [
        primaryKey({ name: 'pk_payment_attempts', columns: [t.paymentId, t.razorpayPaymentId] }),
        index('idx_payment_attempts_payment').on(t.paymentId, t.position),
        index('idx_payment_attempts_rzp_payment').on(t.razorpayPaymentId),
        foreignKey({ name: 'fk_payment_attempts_payment', columns: [t.paymentId], foreignColumns: [payments._id] }).onDelete('cascade'),
    ],
);

export interface WebhookEventSummary {
    razorpayOrderId: string | null;
    razorpayPaymentId: string | null;
    amountPaise: number | null;
    currency: string | null;
    gatewayStatus: string | null;
}

/** Received gateway webhooks: idempotency claims and the audit log (kept; no expiry). */
export const webhookEvents = mysqlTable(
    'webhook_events',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        provider: varchar('provider', { length: 20 }).notNull(),
        eventId: binaryVarchar('event_id', { length: 128 }).notNull(),
        eventType: varchar('event_type', { length: 100 }).notNull().default(''),
        status: varchar('status', { length: 20 }).$type<WebhookEventStatus>().notNull().default('processing'),
        outcome: varchar('outcome', { length: 100 }),
        attempts: int('attempts').notNull().default(1),
        lastError: text('last_error'),
        payloadHash: binaryVarchar('payload_hash', { length: 128 }),
        summary: jsonColumn<WebhookEventSummary>()('summary')
            .notNull()
            .$default(() => ({ razorpayOrderId: null, razorpayPaymentId: null, amountPaise: null, currency: null, gatewayStatus: null })),
        paymentRecordId: idColumn('payment_record_id'),
        orderId: idColumn('order_id'),
        receivedAt: timestamp('received_at').notNull().$defaultFn(() => new Date()),
        claimedAt: timestamp('claimed_at').notNull().$defaultFn(() => new Date()),
        processedAt: timestamp('processed_at'),
    },
    (t) => [
        uniqueIndex('uniq_webhook_events_provider_event').on(t.provider, t.eventId),
        index('idx_webhook_events_received').on(t.receivedAt),
        index('idx_webhook_events_payment_received').on(t.paymentRecordId, t.receivedAt),
        index('idx_webhook_events_status_received').on(t.status, t.receivedAt),
    ],
);

export type CartItemRow = typeof cartItems.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;
export type NewOrderRow = typeof orders.$inferInsert;
export type OrderItemRow = typeof orderItems.$inferSelect;
export type PaymentRow = typeof payments.$inferSelect;
export type NewPaymentRow = typeof payments.$inferInsert;
export type PaymentAttemptRow = typeof paymentAttempts.$inferSelect;
export type WebhookEventRow = typeof webhookEvents.$inferSelect;
