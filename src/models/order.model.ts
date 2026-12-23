import mongoose, { type HydratedDocumentFromSchema } from 'mongoose';

/**
 * Fulfillment status of an order:
 *   Pending     awaiting payment (internal: created at checkout; never chosen by an admin)
 *   Placed      paid: the order is placed (set automatically when the payment is captured)
 *   Processing  being packed (admin)
 *   Shipped     on its way (admin)
 *   Delivered   final (admin)
 *   Cancelled   final (admin, from any stage before Delivered; or automatically when an unpaid order's
 *               payment window expires)
 */
export const ORDER_FULFILLMENT_STATUSES = ['Pending', 'Placed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'] as const;
export type OrderFulfillmentStatus = (typeof ORDER_FULFILLMENT_STATUSES)[number];

/** The stages of a placed order, in order; the statuses an admin can set (see ORDER_TRANSITIONS). */
export const ORDER_STAGES = ['Placed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'] as const satisfies readonly OrderFulfillmentStatus[];

/**
 * Allowed fulfillment moves. While an order is Placed, Processing or Shipped an admin can set any of those
 * stages (forward, or back to correct a mistake) or Delivered, or cancel it. Delivered and Cancelled are
 * final. Pending → Placed is normally done by the payment itself; an admin can make it only for an older
 * cash-on-delivery order.
 */
export const ORDER_TRANSITIONS: Record<OrderFulfillmentStatus, readonly OrderFulfillmentStatus[]> = {
    Pending: ['Placed', 'Cancelled'],
    Placed: ['Processing', 'Shipped', 'Delivered', 'Cancelled'],
    Processing: ['Placed', 'Shipped', 'Delivered', 'Cancelled'],
    Shipped: ['Placed', 'Processing', 'Delivered', 'Cancelled'],
    Delivered: [],
    Cancelled: []
};

// Unpaid: created at checkout, waiting for payment (and on older cash-on-delivery orders until delivery).
// Paid: the payment was captured. Refunded: the whole amount was refunded (refund.processed webhook).
// A partial refund leaves the order Paid; the refunded amount is on its Payment record.
export const ORDER_PAYMENT_STATUSES = ['Unpaid', 'Paid', 'Refunded'] as const;
export type OrderPaymentStatus = (typeof ORDER_PAYMENT_STATUSES)[number];

/**
 * Order Item Subdocument Schema
 * Represents a physical SKU item purchased in the order.
 */
const orderItemSchema = new mongoose.Schema(
    {
        productId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Product',
            required: [true, 'productId is required']
        },
        variantId: {
            type: String,
            default: null
        },
        quantity: {
            type: Number,
            required: [true, 'Item quantity is required'],
            min: [1, 'Quantity must be at least 1']
        },
        priceAtTimeOfPurchase: {
            type: Number,
            required: [true, 'priceAtTimeOfPurchase is required'],
            min: [0, 'priceAtTimeOfPurchase cannot be negative']
        },
        // Embedded display metadata to preserve historical line-item snapshot
        name: {
            type: String,
            trim: true
        },
        category: {
            type: String,
            default: 'General'
        },
        size: {
            type: String,
            trim: true,
            default: null
        },
        image: {
            type: Array,
            default: []
        }
    },
    { _id: true }
);

/**
 * Shipping Address Subdocument Schema
 */
const shippingAddressSchema = new mongoose.Schema(
    {
        firstName: { type: String, required: true, trim: true, maxlength: 60 },
        // Optional: many customers have a single name
        lastName: { type: String, default: '', trim: true, maxlength: 60 },
        email: { type: String, trim: true, lowercase: true, maxlength: 254 },
        phone: { type: String, required: true, trim: true, maxlength: 20 },
        street: { type: String, required: true, trim: true, maxlength: 200 },
        city: { type: String, required: true, trim: true, maxlength: 80 },
        state: { type: String, required: true, trim: true, maxlength: 80 },
        zipcode: { type: String, required: true, trim: true, maxlength: 12 },
        country: { type: String, required: true, trim: true, maxlength: 60 }
    },
    { _id: false }
);

/**
 * Order Schema - Physical Fulfillment Model
 * Dedicated exclusively to order lifecycle, shipment tracking, line items, and financial summary.
 */
const orderSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'User ID is required'],
            index: true
        },
        // The order's reference for customers and support: Razorpay's order id (order_…), set at checkout.
        // Orders placed before Razorpay-only checkout don't have one (they have orderNumber instead).
        razorpayOrderId: {
            type: String,
            trim: true
        },
        // Legacy: the generated ORD-<date>-<random> number of older orders. Not set on new orders.
        orderNumber: {
            type: String,
            trim: true,
            uppercase: true
        },
        items: {
            type: [orderItemSchema],
            required: [true, 'Order items are required'],
            validate: {
                validator: (val: unknown[]) => Array.isArray(val) && val.length > 0,
                message: 'Order items array cannot be empty'
            }
        },
        // Financial Summary Fields
        subTotal: {
            type: Number,
            required: [true, 'subTotal is required'],
            min: [0, 'subTotal cannot be negative']
        },
        taxAmount: {
            type: Number,
            default: 0,
            min: [0, 'taxAmount cannot be negative']
        },
        shippingCost: {
            type: Number,
            default: 0,
            min: [0, 'shippingCost cannot be negative']
        },
        discountAmount: {
            type: Number,
            default: 0,
            min: [0, 'discountAmount cannot be negative']
        },
        grandTotal: {
            type: Number,
            required: [true, 'grandTotal is required'],
            min: [0, 'grandTotal cannot be negative']
        },
        shippingAddress: {
            type: shippingAddressSchema,
            required: [true, 'shippingAddress is required']
        },
        fulfillmentStatus: {
            type: String,
            required: true,
            enum: {
                values: ORDER_FULFILLMENT_STATUSES,
                message: '{VALUE} is not a valid fulfillment status'
            },
            default: 'Pending',
            index: true
        },
        paymentStatus: {
            type: String,
            required: true,
            enum: {
                values: ORDER_PAYMENT_STATUSES,
                message: '{VALUE} is not a valid payment status'
            },
            default: 'Unpaid',
            index: true
        },
        // Operational & tracking metadata
        coupon: {
            type: String,
            trim: true,
            default: ''
        },
        idempotencyKey: {
            type: String,
            sparse: true,
            unique: true
        },
        notes: {
            type: String,
            default: '',
            maxlength: 500
        },
        // Placed with "Buy now" (not from the cart): paying for it leaves the buyer's cart alone
        keepCart: {
            type: Boolean,
            default: false
        },
        // Inventory bookkeeping: stock is deducted when the order is created and given back at most once.
        // Set atomically (see releaseOrderStock) so cancel / refund / delete / expiry can't restock twice.
        stockReleased: {
            type: Boolean,
            default: false
        },
        // Unpaid orders hold stock only until this time; unpaid orders past it are
        // cancelled and their stock released by the reservation sweeper.
        reservationExpiresAt: {
            type: Date,
            default: null
        },
        // Who cancelled: 'system' (payment window expired, gateway failure, refund) or 'admin'.
        // A late payment re-opens a system-cancelled order but never one an admin cancelled on purpose.
        cancelledBy: {
            type: String,
            enum: ['system', 'admin', null],
            default: null
        },
        // Payment arrived after the order had already been cancelled (or a refund failed) — money must go back
        requiresRefund: {
            type: Boolean,
            default: false
        },
        deliveredAt: {
            type: Date,
            default: null
        },
        cancelledAt: {
            type: Date,
            default: null
        },
        cancellationReason: {
            type: String,
            default: null
        }
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true }
    }
);

// Never serialize the per-user idempotency key ("<userId>:<client key>"); set here rather than in the
// options above so Mongoose still infers the timestamp fields
orderSchema.set('toJSON', {
    virtuals: true,
    transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.idempotencyKey;
        return ret;
    }
});

// Payment documents attached through the `payments` virtual populate below
interface LinkedPayment {
    paymentProvider?: string;
    paymentMethod?: string;
}

const linkedPayments = (order: object): LinkedPayment[] | undefined =>
    (order as { payments?: LinkedPayment[] }).payments;

// Backward-compatibility virtual getters & setters for existing frontend & admin views
orderSchema.virtual('amount')
    .get(function () {
        return this.grandTotal;
    })
    .set(function (val: number) {
        this.grandTotal = val;
    });

orderSchema.virtual('status')
    .get(function () {
        return this.fulfillmentStatus;
    })
    .set(function (val: OrderFulfillmentStatus) {
        this.fulfillmentStatus = val;
    });

orderSchema.virtual('payment')
    .get(function () {
        return this.paymentStatus === 'Paid';
    })
    .set(function (val: boolean) {
        this.paymentStatus = val ? 'Paid' : 'Unpaid';
    });

orderSchema.virtual('address')
    .get(function () {
        return this.shippingAddress;
    })
    .set(function (val: OrderDocument['shippingAddress']) {
        this.shippingAddress = val;
    });

orderSchema.virtual('date')
    .get(function () {
        return this.createdAt ? new Date(this.createdAt).getTime() : Date.now();
    });

orderSchema.virtual('paymentMethod')
    .get(function () {
        const payments = linkedPayments(this);
        if (payments && Array.isArray(payments) && payments.length > 0) {
            return payments[0].paymentMethod || payments[0].paymentProvider || 'Razorpay';
        }
        return 'Razorpay';
    });

orderSchema.virtual('paymentProvider')
    .get(function () {
        const payments = linkedPayments(this);
        if (payments && Array.isArray(payments) && payments.length > 0) {
            return payments[0].paymentProvider || 'Razorpay';
        }
        return 'Razorpay';
    });

// Virtual populate for linked Payment documents
orderSchema.virtual('payments', {
    ref: 'Payment',
    localField: '_id',
    foreignField: 'orderId'
});

// Compound & Performance Indexes
// Lists sort newest first with _id as the tiebreaker, so these indexes end with _id too. They supersede the
// same indexes without _id, which can be dropped once these exist.
orderSchema.index({ createdAt: -1, _id: -1 });
orderSchema.index({ userId: 1, createdAt: -1, _id: -1 });
orderSchema.index({ fulfillmentStatus: 1, createdAt: -1, _id: -1 });
orderSchema.index({ paymentStatus: 1, createdAt: -1, _id: -1 });
orderSchema.index({ 'items.productId': 1 });
orderSchema.index({ razorpayOrderId: 1 }, { unique: true, partialFilterExpression: { razorpayOrderId: { $type: 'string' } } });
orderSchema.index({ orderNumber: 1 }, { name: 'orderNumber_legacy', partialFilterExpression: { orderNumber: { $type: 'string' } } });
orderSchema.index(
    { reservationExpiresAt: 1 },
    { partialFilterExpression: { paymentStatus: 'Unpaid', fulfillmentStatus: 'Pending' } }
);

export const Order = mongoose.model('Order', orderSchema);
export type OrderDocument = HydratedDocumentFromSchema<typeof orderSchema>;

/** The fields of an order that checkout and payment responses return to the customer. */
export const toPublicOrder = (order: OrderDocument) => ({
    _id: order._id,
    razorpayOrderId: order.razorpayOrderId ?? null,
    ...(order.orderNumber && { orderNumber: order.orderNumber }), // older orders only
    items: order.items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        size: item.size,
        name: item.name,
        image: item.image,
        quantity: item.quantity,
        priceAtTimeOfPurchase: item.priceAtTimeOfPurchase
    })),
    subTotal: order.subTotal,
    taxAmount: order.taxAmount,
    shippingCost: order.shippingCost,
    discountAmount: order.discountAmount,
    grandTotal: order.grandTotal,
    shippingAddress: order.shippingAddress,
    fulfillmentStatus: order.fulfillmentStatus,
    paymentStatus: order.paymentStatus,
    notes: order.notes,
    reservationExpiresAt: order.reservationExpiresAt,
    createdAt: order.createdAt
});
