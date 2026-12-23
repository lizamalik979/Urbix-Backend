/**
 * Generates dummy shoppers, orders, payments and reviews over an existing catalogue, so the storefront and
 * admin panel have realistic activity to show: product ratings and review counts, order history in every
 * fulfilment stage, and customers ranging from no orders to frequent buyers.
 *
 * Pure apart from the ObjectIds: the same products, seed and `now` always give the same names, orders and
 * ratings. Used by scripts/seedDummyActivity.ts, which writes the result and can remove it again.
 *
 * How dummy data is marked, so it can be found and removed:
 *   users     email ends in @dummy.urbix.test (a reserved .test domain: mail to it never leaves)
 *   orders    orderNumber starts with "DMY-" and the order has no razorpayOrderId, so payment jobs never
 *             ask Razorpay about it
 *   payments  belong to a dummy user's order
 *   reviews   written by a dummy user
 */
import { Types } from 'mongoose';
import { makeRng } from './dummyCatalog.js';

export const DUMMY_EMAIL_DOMAIN = 'dummy.urbix.test';
export const DUMMY_EMAIL = /@dummy\.urbix\.test$/;
export const DUMMY_ORDER_NUMBER = /^DMY-/;
/** Every dummy shopper can sign in with their email and this password. */
export const DUMMY_PASSWORD = 'Dummy@1234';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const DELIVERY_CHARGE = 10;
const FREE_DELIVERY_THRESHOLD = 499;

/** A product as the seed script reads it: only active variants with a price. */
export interface SourceProduct {
    _id: Types.ObjectId;
    name: string;
    category: string;
    image: string[];
    price: number;
    variants: { label: string; price: number }[];
}

export interface DummyActivityOptions {
    users?: number;
    seed?: number;
    now?: Date;
    /** How far back (days) accounts and orders go. */
    days?: number;
}

interface Address {
    firstName: string;
    lastName: string;
    phone: string;
    street: string;
    city: string;
    state: string;
    zipcode: string;
    country: string;
}

export interface DummyUser {
    _id: Types.ObjectId;
    name: string;
    email: string;
    emailVerified: boolean;
    role: 'user';
    phone: string;
    pincode: string;
    whatsappOptIn: boolean;
    cartData: Record<string, never>;
    wishlist: Types.ObjectId[];
    addresses: (Omit<Address, 'firstName' | 'lastName'> & { _id: Types.ObjectId; label: 'Home' | 'Work'; firstName: string; lastName: string; isDefault: boolean; createdAt: Date; updatedAt: Date })[];
    createdAt: Date;
    updatedAt: Date;
}

export type DummyFulfillment = 'Placed' | 'Processing' | 'Shipped' | 'Delivered' | 'Cancelled';

export interface DummyOrder {
    _id: Types.ObjectId;
    userId: Types.ObjectId;
    orderNumber: string;
    items: {
        _id: Types.ObjectId;
        productId: Types.ObjectId;
        variantId: string | null;
        size: string | null;
        quantity: number;
        priceAtTimeOfPurchase: number;
        name: string;
        category: string;
        image: string[];
    }[];
    subTotal: number;
    taxAmount: number;
    shippingCost: number;
    discountAmount: number;
    grandTotal: number;
    shippingAddress: Address & { email: string };
    fulfillmentStatus: DummyFulfillment;
    paymentStatus: 'Paid' | 'Unpaid' | 'Refunded';
    coupon: string;
    notes: string;
    keepCart: boolean;
    // Stock was never deducted for dummy orders, so nothing may ever be given back for them
    stockReleased: true;
    reservationExpiresAt: null;
    cancelledBy: 'system' | 'admin' | null;
    requiresRefund: false;
    deliveredAt: Date | null;
    cancelledAt: Date | null;
    cancellationReason: string | null;
    createdAt: Date;
    updatedAt: Date;
}

export interface DummyPayment {
    _id: Types.ObjectId;
    orderId: Types.ObjectId;
    userId: Types.ObjectId;
    paymentProvider: 'Razorpay';
    paymentMethod: string | null;
    amount: number;
    amountPaise: number;
    currency: 'INR';
    status: 'Success' | 'Failed' | 'Refunded';
    attempts: [];
    failedAttempts: number;
    succeededOnAttempt: number | null;
    errorMessage: string | null;
    refundedPaise?: number;
    createdAt: Date;
    updatedAt: Date;
}

export interface DummyReview {
    _id: Types.ObjectId;
    productId: Types.ObjectId;
    userId: Types.ObjectId;
    userName: string;
    rating: number;
    title: string;
    comment: string;
    verifiedPurchase: true;
    status: 'approved' | 'pending' | 'rejected';
    isApproved: boolean;
    approvedByEmail: string;
    approvedAt?: Date;
    rejectionReason: string;
    createdAt: Date;
    updatedAt: Date;
}

export interface DummyActivity {
    users: DummyUser[];
    orders: DummyOrder[];
    payments: DummyPayment[];
    reviews: DummyReview[];
}

const FIRST_NAMES = [
    'Aarav', 'Aditi', 'Aisha', 'Akash', 'Ananya', 'Arjun', 'Bhavna', 'Chetan', 'Deepa', 'Dev', 'Divya', 'Farhan',
    'Gaurav', 'Harsh', 'Ishita', 'Jaya', 'Karan', 'Kavya', 'Lakshmi', 'Manish', 'Meera', 'Mohit', 'Neha', 'Nikhil',
    'Pooja', 'Pranav', 'Priya', 'Rahul', 'Riya', 'Rohan', 'Sakshi', 'Sameer', 'Sana', 'Shreya', 'Siddharth', 'Simran',
    'Sneha', 'Tanvi', 'Tarun', 'Uday', 'Vandana', 'Varun', 'Vikram', 'Yash', 'Zoya', 'Imran', 'Gurpreet', 'Anjali'
];
const LAST_NAMES = [
    'Sharma', 'Verma', 'Gupta', 'Singh', 'Patel', 'Reddy', 'Iyer', 'Nair', 'Khan', 'Mehta', 'Joshi', 'Kapoor',
    'Malhotra', 'Chopra', 'Das', 'Banerjee', 'Mukherjee', 'Rao', 'Pillai', 'Shah', 'Agarwal', 'Bose', 'Kulkarni',
    'Desai', 'Menon', 'Saxena', 'Bhatt', 'Chauhan', 'Thakur', 'Sethi'
];
/** City, state, first three digits of its PIN codes. */
const CITIES: [string, string, string][] = [
    ['Gurugram', 'Haryana', '122'], ['New Delhi', 'Delhi', '110'], ['Noida', 'Uttar Pradesh', '201'],
    ['Mumbai', 'Maharashtra', '400'], ['Pune', 'Maharashtra', '411'], ['Bengaluru', 'Karnataka', '560'],
    ['Hyderabad', 'Telangana', '500'], ['Chennai', 'Tamil Nadu', '600'], ['Kolkata', 'West Bengal', '700'],
    ['Ahmedabad', 'Gujarat', '380'], ['Jaipur', 'Rajasthan', '302'], ['Lucknow', 'Uttar Pradesh', '226'],
    ['Chandigarh', 'Chandigarh', '160'], ['Kochi', 'Kerala', '682'], ['Indore', 'Madhya Pradesh', '452']
];
const STREETS = ['MG Road', 'Station Road', 'Park Street', 'Ring Road', 'Civil Lines', 'Model Town', 'Sector 21', 'Lake View Road', 'Gandhi Nagar', 'Nehru Place'];

const TITLES: Record<number, string[]> = {
    5: ['Excellent!', 'Absolutely love it', 'Best I have tried', 'Will buy again', 'Top quality'],
    4: ['Very good', 'Good value', 'Pretty good', 'Nice product', 'Happy with it'],
    3: ['Okay', 'Average', 'Decent, not great', 'It is fine'],
    2: ['Not great', 'Disappointed', 'Below expectations'],
    1: ['Very poor', 'Would not recommend', 'Waste of money']
};
const COMMENTS: Record<number, string[]> = {
    5: [
        'Fresh and tastes exactly like it should. The whole family liked it.',
        'Great quality for the price. Packaging was neat and delivery was quick.',
        'I order this every month now. Consistent quality every time.',
        'Tastes homemade. Much better than what I get at my local store.',
        'Really fresh, well sealed and the quantity is generous.'
    ],
    4: [
        'Good product overall. Slightly pricey but the quality makes up for it.',
        'Tastes good and arrived on time. Would have liked a resealable pack.',
        'Nice and fresh. Lost one star because the pack was a little dented.',
        'Good quality, close to what the description says.',
        'Liked it. Will try the other flavours too.'
    ],
    3: [
        'It is okay. Nothing special, does the job.',
        'Average taste. Expected a bit more for this price.',
        'Quality is fine but the pack was smaller than I thought.',
        'Decent, though I have had better from other brands.'
    ],
    2: [
        'Did not taste fresh. The expiry date was quite close.',
        'Packaging was damaged and some of it had spilled.',
        'Not worth the price. Taste was bland.'
    ],
    1: [
        'Arrived stale. Very disappointed.',
        'Wrong item delivered and the taste was off.',
        'Poor quality, will not order again.'
    ]
};
const REJECTION_REASONS = ['Contains a phone number', 'Not about the product', 'Duplicate of an earlier review', 'Inappropriate language'];
const ADMIN_CANCEL_REASONS = ['Customer asked to cancel', 'Item out of stock at the warehouse', 'Address not serviceable', 'Duplicate order'];
const SYSTEM_CANCEL_REASON = 'Payment window expired';
const PAYMENT_METHODS: [string, number][] = [['upi', 55], ['card', 20], ['netbanking', 13], ['wallet', 12]];
const MODERATOR = `moderator@${DUMMY_EMAIL_DOMAIN}`;

const round2 = (n: number): number => Math.round(n * 100) / 100;
const minDate = (a: Date, b: Date): Date => (a.getTime() < b.getTime() ? a : b);

export const generateDummyActivity = (products: SourceProduct[], options: DummyActivityOptions = {}): DummyActivity => {
    const { users: userCount = 60, seed = 7, now = new Date(), days = 180 } = options;
    if (products.length === 0) throw new Error('No products to order: import a catalogue first');

    const rand = makeRng(seed);
    const int = (min: number, max: number): number => min + Math.floor(rand() * (max - min + 1));
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)];
    const weighted = <T>(entries: readonly [T, number][]): T => {
        let r = rand() * entries.reduce((s, [, w]) => s + w, 0);
        for (const [value, w] of entries) if ((r -= w) < 0) return value;
        return entries[entries.length - 1][0];
    };
    /** Roughly normal, mean 0, sd 1 (sum of uniforms). */
    const gauss = (): number => (rand() + rand() + rand() + rand() + rand() + rand() - 3) * Math.SQRT2;
    const at = (ms: number): Date => new Date(Math.min(ms, now.getTime()));

    // Popularity: a shuffled pool of products with Zipf-like weights, so a few products sell (and get
    // reviewed) a lot, many a little, and most of the catalogue not at all
    const pool = [...products];
    for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const hot = pool.slice(0, Math.min(pool.length, 200));
    const hotWeights: [SourceProduct, number][] = hot.map((p, i) => [p, 1 / Math.pow(i + 1, 0.8)]);
    // Each product has a typical rating, so the rating filter has products in every band
    const quality = new Map<string, number>(hot.map((p) => [String(p._id), weighted<number>([[4.6, 30], [4.0, 35], [3.3, 20], [2.2, 15]])]));

    const users: DummyUser[] = [];
    const orders: DummyOrder[] = [];
    const payments: DummyPayment[] = [];
    const reviews: DummyReview[] = [];
    const usedEmails = new Set<string>();
    let orderSeq = 0;

    for (let u = 0; u < userCount; u++) {
        const firstName = pick(FIRST_NAMES);
        const lastName = pick(LAST_NAMES);
        let email = `${firstName}.${lastName}`.toLowerCase();
        for (let n = 2; usedEmails.has(email); n++) email = `${firstName}.${lastName}${n}`.toLowerCase();
        usedEmails.add(email);

        const [city, state, pinPrefix] = pick(CITIES);
        const zipcode = `${pinPrefix}${String(int(1, 99)).padStart(3, '0')}`;
        const phone = `${pick(['6', '7', '8', '9'])}${String(int(0, 999_999_999)).padStart(9, '0')}`;
        const joined = new Date(now.getTime() - rand() * days * DAY);
        const home = { phone, street: `${int(1, 400)}, ${pick(STREETS)}`, city, state, zipcode, country: 'India' };
        const userId = new Types.ObjectId();
        const addresses: DummyUser['addresses'] = [
            { _id: new Types.ObjectId(), label: 'Home', firstName, lastName, ...home, isDefault: true, createdAt: joined, updatedAt: joined }
        ];
        if (rand() < 0.3) {
            const [wCity, wState, wPin] = pick(CITIES);
            addresses.push({
                _id: new Types.ObjectId(), label: 'Work', firstName, lastName, phone, street: `Floor ${int(1, 12)}, ${pick(STREETS)}`,
                city: wCity, state: wState, zipcode: `${wPin}${String(int(1, 99)).padStart(3, '0')}`, country: 'India',
                isDefault: false, createdAt: joined, updatedAt: joined
            });
        }
        const wishlist = [...new Set(Array.from({ length: weighted([[0, 40], [2, 30], [5, 20], [10, 10]]) }, () => String(weighted(hotWeights)._id)))]
            .map((id) => new Types.ObjectId(id));

        users.push({
            _id: userId,
            name: `${firstName} ${lastName}`,
            email: `${email}@${DUMMY_EMAIL_DOMAIN}`,
            emailVerified: rand() < 0.85,
            role: 'user',
            phone: rand() < 0.7 ? phone : '',
            pincode: zipcode,
            whatsappOptIn: rand() < 0.4,
            cartData: {},
            wishlist,
            addresses,
            createdAt: joined,
            updatedAt: joined
        });

        // About one shopper in five never orders; a few order often
        const orderCount = weighted<number>([[0, 20], [1, 22], [2, 18], [3, 12], [5, 12], [8, 10], [14, 6]]);
        const span = now.getTime() - joined.getTime();
        const times = Array.from({ length: orderCount }, () => joined.getTime() + rand() * span).sort((a, b) => a - b);
        const reviewed = new Set<string>();
        const reviewHabit = rand(); // some shoppers review almost everything, some nothing

        for (const time of times) {
            const createdAt = new Date(time);
            const ageDays = (now.getTime() - time) / DAY;
            const address = pick(addresses);

            const lines = new Map<string, DummyOrder['items'][number]>();
            const lineCount = weighted<number>([[1, 40], [2, 30], [3, 20], [4, 10]]);
            for (let attempt = 0; lines.size < lineCount && attempt < lineCount * 4; attempt++) {
                const product = weighted(hotWeights);
                const variant = product.variants.length ? pick(product.variants) : null;
                const key = `${product._id}|${variant?.label ?? ''}`;
                if (lines.has(key)) continue;
                lines.set(key, {
                    _id: new Types.ObjectId(),
                    productId: product._id,
                    variantId: variant?.label ?? null,
                    size: variant?.label ?? null,
                    quantity: weighted<number>([[1, 70], [2, 22], [3, 8]]),
                    priceAtTimeOfPurchase: variant?.price ?? product.price,
                    name: product.name,
                    category: product.category,
                    image: product.image
                });
            }
            const items = [...lines.values()];
            const subTotal = round2(items.reduce((s, i) => s + i.priceAtTimeOfPurchase * i.quantity, 0));
            const shippingCost = subTotal >= FREE_DELIVERY_THRESHOLD ? 0 : DELIVERY_CHARGE;
            const grandTotal = round2(subTotal + shippingCost);

            // Recent orders are still moving; older ones are delivered or cancelled
            const fulfillmentStatus: DummyFulfillment = ageDays < 2
                ? weighted([['Placed', 50], ['Processing', 30], ['Shipped', 10], ['Cancelled', 10]])
                : ageDays < 6
                    ? weighted([['Processing', 20], ['Shipped', 50], ['Delivered', 20], ['Cancelled', 10]])
                    : weighted([['Delivered', 88], ['Cancelled', 12]]);
            // A cancelled order was either never paid (window expired) or paid and refunded by an admin
            const cancelledBy = fulfillmentStatus === 'Cancelled' ? (rand() < 0.5 ? 'system' : 'admin') : null;
            const paid = cancelledBy !== 'system';
            const paymentStatus = cancelledBy === 'admin' ? 'Refunded' : paid ? 'Paid' : 'Unpaid';
            const deliveredAt = fulfillmentStatus === 'Delivered' ? at(time + int(2, 5) * DAY + int(0, 10) * HOUR) : null;
            const cancelledAt = cancelledBy === 'system' ? at(time + 30 * 60 * 1000) : cancelledBy === 'admin' ? at(time + int(1, 30) * HOUR) : null;
            const updatedAt = deliveredAt ?? cancelledAt ?? (fulfillmentStatus === 'Placed' ? createdAt : at(time + int(4, 36) * HOUR));

            orderSeq += 1;
            const ymd = createdAt.toISOString().slice(0, 10).replace(/-/g, '');
            const order: DummyOrder = {
                _id: new Types.ObjectId(),
                userId,
                orderNumber: `DMY-${ymd}-${String(orderSeq).padStart(5, '0')}`,
                items,
                subTotal,
                taxAmount: 0,
                shippingCost,
                discountAmount: 0,
                grandTotal,
                shippingAddress: { firstName: address.firstName, lastName: address.lastName, email: `${email}@${DUMMY_EMAIL_DOMAIN}`, phone: address.phone, street: address.street, city: address.city, state: address.state, zipcode: address.zipcode, country: address.country },
                fulfillmentStatus,
                paymentStatus,
                coupon: '',
                notes: rand() < 0.1 ? pick(['Please leave at the door', 'Call before delivery', 'Deliver after 6 pm']) : '',
                keepCart: false,
                stockReleased: true,
                reservationExpiresAt: null,
                cancelledBy,
                requiresRefund: false,
                deliveredAt,
                cancelledAt,
                cancellationReason: cancelledBy === 'system' ? SYSTEM_CANCEL_REASON : cancelledBy === 'admin' ? pick(ADMIN_CANCEL_REASONS) : null,
                createdAt,
                updatedAt
            };
            orders.push(order);

            const amountPaise = Math.round(grandTotal * 100);
            const failedAttempts = weighted<number>([[0, 85], [1, 12], [2, 3]]);
            payments.push({
                _id: new Types.ObjectId(),
                orderId: order._id,
                userId,
                paymentProvider: 'Razorpay',
                paymentMethod: paid ? weighted(PAYMENT_METHODS) : null,
                amount: grandTotal,
                amountPaise,
                currency: 'INR',
                status: cancelledBy === 'system' ? 'Failed' : cancelledBy === 'admin' ? 'Refunded' : 'Success',
                attempts: [],
                failedAttempts: paid ? failedAttempts : 0,
                succeededOnAttempt: paid ? failedAttempts + 1 : null,
                errorMessage: paid ? null : SYSTEM_CANCEL_REASON,
                ...(cancelledBy === 'admin' && { refundedPaise: amountPaise }),
                createdAt,
                updatedAt: cancelledAt ?? at(time + int(1, 5) * 60 * 1000)
            });

            // Reviews: only for delivered items, at most one per shopper and product
            if (!deliveredAt) continue;
            for (const item of items) {
                const productKey = String(item.productId);
                if (reviewed.has(productKey) || rand() > reviewHabit * 0.9) continue;
                reviewed.add(productKey);
                const base = quality.get(productKey) ?? 4;
                const rating = Math.max(1, Math.min(5, Math.round(base + gauss() * 0.7)));
                const reviewedAt = at(deliveredAt.getTime() + int(1, 10) * DAY + int(0, 23) * HOUR);
                const status = weighted<DummyReview['status']>([['approved', 82], ['pending', 12], ['rejected', 6]]);
                reviews.push({
                    _id: new Types.ObjectId(),
                    productId: item.productId,
                    userId,
                    userName: `${firstName} ${lastName}`,
                    rating,
                    title: rand() < 0.75 ? pick(TITLES[rating]) : '',
                    comment: pick(COMMENTS[rating]),
                    verifiedPurchase: true,
                    status,
                    isApproved: status === 'approved',
                    approvedByEmail: status === 'pending' ? '' : MODERATOR,
                    ...(status !== 'pending' && { approvedAt: minDate(new Date(reviewedAt.getTime() + int(1, 48) * HOUR), now) }),
                    rejectionReason: status === 'rejected' ? pick(REJECTION_REASONS) : '',
                    createdAt: reviewedAt,
                    updatedAt: reviewedAt
                });
            }
        }
    }

    return { users, orders, payments, reviews };
};
