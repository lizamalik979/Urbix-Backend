/**
 * Shared fixtures for the checkout / payment / webhook database tests: products, a fake Razorpay (no network
 * call can reach the real one), checkout requests and signatures.
 *
 * Import this before useTestApp() runs (it sets the Razorpay and rate-limit environment the app reads).
 */
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { products, type NewProductRow, type ProductRow, type ProductVariant } from '../../src/db/schema/products.js';
import { getRazorpay } from '../../src/utils/gateways.js';
import type { RazorpayPaymentEntity } from '../../src/services/razorpay.js';

// Never the developer's real (test-mode) keys: every Razorpay call goes to the fake below
process.env.RAZORPAY_KEY_ID = 'rzp_test_fake_key';
process.env.RAZORPAY_KEY_SECRET = 'fake_key_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'fake_webhook_secret';
process.env.CHECKOUT_RATE_LIMIT = '10000';
process.env.PAYMENT_VERIFY_RATE_LIMIT = '10000';
process.env.API_RATE_LIMIT = '100000';
process.env.LOG_LEVEL = 'silent';

// ---------- Fake Razorpay ----------

export interface FakeRazorpay {
    /** Razorpay orders created by checkout: id → amount (paise). */
    orders: Map<string, { amount: number; currency: string; receipt: string }>;
    /** Razorpay payments the fake knows, by id. */
    payments: Map<string, RazorpayPaymentEntity>;
    /** Make the next orders.create calls fail. */
    failOrderCreate: boolean;
    /** Make payments.fetch / orders.fetchPayments fail (as Razorpay being down). */
    failFetch: boolean;
    captured: string[];
    /** A payment on a Razorpay order (status captured unless given). */
    pay(razorpayOrderId: string, overrides?: Partial<RazorpayPaymentEntity>): RazorpayPaymentEntity;
    reset(): void;
}

let seq = 0;
const nextId = (prefix: string) => `${prefix}_${Date.now().toString(36)}${(++seq).toString(36)}${crypto.randomBytes(3).toString('hex')}`;

const unavailable = () => Object.assign(new Error('Razorpay unavailable'), { statusCode: 503 });

export const fakeRazorpay: FakeRazorpay = {
    orders: new Map(),
    payments: new Map(),
    failOrderCreate: false,
    failFetch: false,
    captured: [],
    pay(razorpayOrderId, overrides = {}) {
        const order = this.orders.get(razorpayOrderId);
        const entity: RazorpayPaymentEntity = {
            id: nextId('pay'),
            order_id: razorpayOrderId,
            amount: order?.amount ?? 0,
            currency: 'INR',
            status: 'captured',
            method: 'upi',
            created_at: Math.floor(Date.now() / 1000),
            amount_refunded: 0,
            refund_status: null,
            ...overrides,
        };
        this.payments.set(entity.id, entity);
        return entity;
    },
    reset() {
        this.orders.clear();
        this.payments.clear();
        this.failOrderCreate = false;
        this.failFetch = false;
        this.captured = [];
    },
};

/** Replaces the Razorpay client's API groups with the fake (the app shares the same cached client). */
export const installFakeRazorpay = (): FakeRazorpay => {
    const client = getRazorpay() as unknown as Record<string, unknown>;
    client.orders = {
        create: async ({ amount, currency, receipt }: { amount: number; currency: string; receipt: string }) => {
            if (fakeRazorpay.failOrderCreate) throw unavailable();
            const id = nextId('order');
            fakeRazorpay.orders.set(id, { amount, currency, receipt });
            return { id, amount, currency, receipt, status: 'created' };
        },
        fetchPayments: async (orderId: string) => {
            if (fakeRazorpay.failFetch) throw unavailable();
            return { items: [...fakeRazorpay.payments.values()].filter((p) => p.order_id === orderId).map((p) => ({ ...p })) };
        },
    };
    client.payments = {
        fetch: async (paymentId: string) => {
            if (fakeRazorpay.failFetch) throw unavailable();
            const p = fakeRazorpay.payments.get(paymentId);
            if (!p) throw Object.assign(new Error('The id provided does not exist'), { statusCode: 400 });
            return { ...p };
        },
        capture: async (paymentId: string, amount: number) => {
            const p = fakeRazorpay.payments.get(paymentId);
            if (!p) throw Object.assign(new Error('The id provided does not exist'), { statusCode: 400 });
            if (p.status !== 'authorized') throw Object.assign(new Error('already captured'), { statusCode: 400 });
            if (Number(p.amount) !== amount) throw Object.assign(new Error('amount mismatch'), { statusCode: 400 });
            p.status = 'captured';
            fakeRazorpay.captured.push(paymentId);
            return { ...p };
        },
    };
    return fakeRazorpay;
};

// ---------- Signatures ----------

export const hmac = (payload: string | Buffer, secret: string) => crypto.createHmac('sha256', secret).update(payload).digest('hex');

/** The checkout callback body Razorpay Checkout hands the storefront. */
export const verifyBody = (razorpayOrderId: string, razorpayPaymentId: string, extra: Record<string, unknown> = {}) => ({
    razorpay_order_id: razorpayOrderId,
    razorpay_payment_id: razorpayPaymentId,
    razorpay_signature: hmac(`${razorpayOrderId}|${razorpayPaymentId}`, process.env.RAZORPAY_KEY_SECRET as string),
    ...extra,
});

/** POSTs a signed webhook (raw JSON body, as Razorpay sends it). */
export const sendWebhook = async (baseUrl: string, body: unknown, { eventId, signature }: { eventId?: string; signature?: string } = {}) => {
    const raw = JSON.stringify(body);
    const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-razorpay-signature': signature ?? hmac(raw, process.env.RAZORPAY_WEBHOOK_SECRET as string),
    };
    if (eventId) headers['x-razorpay-event-id'] = eventId;
    const res = await fetch(`${baseUrl}/webhook`, { method: 'POST', headers, body: raw });
    const text = await res.text();
    let parsed: any = text;
    try {
        parsed = JSON.parse(text);
    } catch {
        // not JSON
    }
    return { status: res.status, body: parsed };
};

// ---------- Products ----------

let productCounter = 0;

/** A products row (plain product sold as 'Standard' unless attributes / variants are given). */
export const insertProduct = async (overrides: Partial<NewProductRow> = {}): Promise<ProductRow> => {
    const n = ++productCounter;
    const _id = overrides._id ?? newId();
    await db.insert(products).values({
        name: `Test Product ${n}`,
        description: 'A product for tests',
        price: 100,
        image: [`https://img.example.test/${n}.jpg`],
        category: 'Snacks',
        date: Date.now(),
        stock: 10,
        ...overrides,
        _id,
    });
    const [row] = await db.select().from(products).where(eq(products._id, _id));
    return row;
};

/** A variant with sensible defaults (only the fields checkout reads matter). */
export const variant = (label: string, stock: number, price = 150): ProductVariant => ({
    options: [{ name: 'Size', value: label }],
    label,
    title: label,
    sku: `SKU-${label}-${crypto.randomBytes(2).toString('hex')}`,
    barcode: '',
    status: 'active',
    isDefault: false,
    position: 0,
    images: [],
    price,
    mrp: null,
    costPrice: null,
    discountPercent: 0,
    gstRate: null,
    hsnCode: '',
    priceIncludesTax: true,
    stock,
    lowStockThreshold: 0,
    trackInventory: true,
    allowBackorder: false,
    minOrderQty: 1,
    maxOrderQty: null,
    warehouse: '',
    netWeight: null,
    netWeightUnit: 'g',
    shippingWeight: null,
    dimensions: { length: null, width: null, height: null },
    packSize: null,
    shortDescription: '',
    highlights: [],
    specs: [],
    nutrition: { energyKcal: null, protein: null, carbohydrates: null, sugar: null, fat: null, saturatedFat: null, sodium: null },
});

/** A product with Size variants, e.g. variantProduct({ M: 2, L: 5 }); `stock` is the sum. */
export const variantProduct = (stockBySize: Record<string, number>, overrides: Partial<NewProductRow> = {}) =>
    insertProduct({
        attributes: [{ name: 'Size', values: Object.keys(stockBySize) }],
        variants: Object.entries(stockBySize).map(([label, stock]) => variant(label, stock)),
        stock: Object.values(stockBySize).reduce((a, b) => a + b, 0),
        ...overrides,
    });

export const productRow = async (id: string): Promise<ProductRow> => {
    const [row] = await db.select().from(products).where(eq(products._id, id));
    return row;
};

// ---------- Checkout ----------

export const address = {
    firstName: 'Asha',
    lastName: 'Rao',
    email: 'Asha@Example.test',
    phone: '9876543210',
    street: '12 MG Road',
    city: 'Bengaluru',
    state: 'Karnataka',
    zipcode: '560001',
    country: 'India',
};

export const checkoutBody = (items: Array<{ productId: string; size?: string; quantity?: number }>, extra: Record<string, unknown> = {}) => ({
    items: items.map((i) => ({ size: 'Standard', quantity: 1, ...i })),
    shippingAddress: address,
    ...extra,
});
