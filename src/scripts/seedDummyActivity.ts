/**
 * Fill the database with dummy shoppers, orders, payments and reviews over the products already in it
 * (see utils/dummyActivity.ts), then recalculate the reviewed products' ratings. Nothing goes through
 * Razorpay, and stock isn't touched: the orders are history, not checkouts.
 *
 *   npm run seed:dummy-activity                       # 60 shoppers (refuses if dummy shoppers already exist)
 *   npm run seed:dummy-activity -- --users=150 --seed=3
 *   npm run seed:dummy-activity -- --dry-run          # generate and summarise, write nothing
 *   npm run seed:dummy-activity -- --reset            # remove the earlier dummy activity, then seed again
 *   npm run seed:dummy-activity -- --remove           # remove it (and put the products' ratings back)
 *
 * Every dummy shopper signs in with their @dummy.urbix.test email and the password in DUMMY_PASSWORD.
 */
import 'dotenv/config';
import bcrypt from 'bcrypt';
import mongoose, { Types } from 'mongoose';
import { connectDB } from '../db/MongoDB.js';
import { Product } from '../models/product.model.js';
import { User } from '../models/user.model.js';
import { Order } from '../models/order.model.js';
import { Payment } from '../models/payment.model.js';
import { Review } from '../models/review.model.js';
import {
    DUMMY_EMAIL, DUMMY_ORDER_NUMBER, DUMMY_PASSWORD, generateDummyActivity, type SourceProduct
} from '../utils/dummyActivity.js';

const arg = (name: string): string | undefined => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : undefined;
};
const has = (name: string): boolean => process.argv.includes(`--${name}`);
const count = (rows: unknown[], key: (row: never) => string) =>
    Object.entries(rows.reduce<Record<string, number>>((acc, row) => {
        const k = key(row as never);
        acc[k] = (acc[k] || 0) + 1;
        return acc;
    }, {})).map(([k, n]) => `${k} ${n}`).join(', ');

const recalculateRatings = async (productIds: Iterable<string>) => {
    const ids = [...new Set(productIds)];
    for (let i = 0; i < ids.length; i += 20) {
        await Promise.all(ids.slice(i, i + 20).map((id) => Review.calculateProductRating(id)));
    }
    return ids.length;
};

const removeDummyActivity = async (dryRun: boolean) => {
    const users = await User.find({ email: DUMMY_EMAIL }).select('_id').lean();
    const userIds = users.map((u) => u._id);
    const orderFilter = { $or: [{ userId: { $in: userIds } }, { orderNumber: DUMMY_ORDER_NUMBER }] };
    const orderIds = (await Order.find(orderFilter).select('_id').lean()).map((o) => o._id);
    const reviewedProducts = (await Review.find({ userId: { $in: userIds } }).select('productId').lean()).map((r) => String(r.productId));
    const paymentFilter = { $or: [{ userId: { $in: userIds } }, { orderId: { $in: orderIds } }] };

    const summary = `${users.length} shoppers, ${orderIds.length} orders, ${await Payment.countDocuments(paymentFilter)} payments, ${reviewedProducts.length} reviews`;
    if (dryRun) {
        console.log(`Would remove ${summary}`);
        return;
    }
    // Reviews go first so the rating recalculation below no longer counts them
    await Review.deleteMany({ userId: { $in: userIds } });
    await Payment.deleteMany(paymentFilter);
    await Order.deleteMany(orderFilter);
    await User.deleteMany({ _id: { $in: userIds } });
    const products = await recalculateRatings(reviewedProducts);
    console.log(`Removed ${summary}; recalculated the rating of ${products} products`);
};

const main = async () => {
    const dryRun = has('dry-run');
    await connectDB();

    if (has('remove')) {
        await removeDummyActivity(dryRun);
        return;
    }
    if (has('reset')) {
        await removeDummyActivity(dryRun);
    } else if (await User.exists({ email: DUMMY_EMAIL })) {
        console.error('Dummy shoppers already exist. Use --reset to replace them or --remove to delete them.');
        process.exitCode = 1;
        return;
    }

    const users = Number(arg('users') ?? 60);
    const seed = Number(arg('seed') ?? 7);
    if (!Number.isInteger(users) || users < 1 || users > 5000) throw new Error('--users must be a whole number from 1 to 5000');
    if (!Number.isInteger(seed)) throw new Error('--seed must be a whole number');

    // Only what can actually be bought: active variants with a price (or the product price without variants)
    const raw = await Product.find({ price: { $gt: 0 } })
        .select('name category image price variants.label variants.price variants.status')
        .lean<{ _id: Types.ObjectId; name: string; category: string; image: string[]; price: number; variants: { label?: string; price?: number | null; status?: string }[] }[]>();
    const products: SourceProduct[] = raw.flatMap((p) => {
        const variants = (p.variants || [])
            .filter((v) => v.status === 'active' && typeof v.price === 'number' && v.price > 0)
            .map((v) => ({ label: v.label || '', price: v.price as number }));
        if (p.variants?.length && variants.length === 0) return [];
        return [{ _id: p._id, name: p.name, category: p.category, image: p.image, price: p.price, variants }];
    });

    const activity = generateDummyActivity(products, { users, seed });
    const { orders, payments, reviews } = activity;

    console.log(`${dryRun ? 'Would create' : 'Creating'} ${activity.users.length} shoppers, ${orders.length} orders, ${payments.length} payments, ${reviews.length} reviews (from ${products.length} products)`);
    console.log(`  orders:  ${count(orders, (o: { fulfillmentStatus: string; paymentStatus: string }) => `${o.fulfillmentStatus}/${o.paymentStatus}`)}`);
    console.log(`  reviews: ${count(reviews, (r: { status: string }) => r.status)}; ratings ${count(reviews, (r: { rating: number }) => `${r.rating}★`)}`);
    const password = await bcrypt.hash(DUMMY_PASSWORD, 10);
    // Build each document through its model (defaults, casting, validation), then insert it raw so the
    // generated createdAt / updatedAt are kept (a Mongoose insert would stamp "now"). Validating everything
    // before the first write means a schema mismatch writes nothing (and a dry run reports it).
    const build = (Model: mongoose.Model<any>, docs: object[]) => docs.map((doc) => {
        const built = new Model(doc);
        const error = built.validateSync();
        if (error) throw new Error(`${Model.modelName}: ${error.message}`);
        return built.toObject({ virtuals: false });
    });
    const docs = {
        users: build(User, activity.users.map((u) => ({ ...u, password }))),
        orders: build(Order, orders),
        payments: build(Payment, payments),
        reviews: build(Review, reviews)
    };
    if (dryRun) return;

    await User.collection.insertMany(docs.users);
    await Order.collection.insertMany(docs.orders);
    await Payment.collection.insertMany(docs.payments);
    if (docs.reviews.length) await Review.collection.insertMany(docs.reviews);

    const rated = await recalculateRatings(reviews.map((r) => String(r.productId)));
    console.log(`Done. Recalculated the rating of ${rated} products.`);
    const sample = activity.users.find((u) => orders.some((o) => o.userId.equals(u._id))) ?? activity.users[0];
    console.log(`Sign in as any dummy shopper, e.g. ${sample.email} / ${DUMMY_PASSWORD}`);
};

main()
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
