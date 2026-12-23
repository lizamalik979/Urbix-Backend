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
 *
 * Each run is one transaction: a row the tables refuse writes nothing, and --reset replaces the old activity
 * atomically. A dry run of a seed does the whole run inside the transaction and rolls it back, so it reports
 * the same errors a real run would, without keeping anything.
 */
import 'dotenv/config';
import { closeDb } from '../db/pool.js';
import { withTransaction } from '../db/tx.js';
import { hashPassword } from '../services/authTokens.js';
import { DUMMY_PASSWORD, generateDummyActivity } from '../utils/dummyActivity.js';
import {
    countDummyActivity, hasDummyUsers, insertDummyActivity, loadSourceProducts, removeDummyActivity, type DummyActivityCounts
} from '../repositories/dummyActivity.js';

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
const summary = (c: DummyActivityCounts) => `${c.users} shoppers, ${c.orders} orders, ${c.payments} payments, ${c.reviews} reviews`;

/** Thrown to roll a dry run back. */
class DryRun extends Error {}

const main = async () => {
    const dryRun = has('dry-run');

    if (has('remove')) {
        if (dryRun) {
            console.log(`Would remove ${summary(await countDummyActivity())}`);
            return;
        }
        const removed = await withTransaction((tx) => removeDummyActivity(tx));
        console.log(`Removed ${summary(removed)}; recalculated the rating of ${removed.ratedProducts} products`);
        return;
    }
    const reset = has('reset');
    if (!reset && await hasDummyUsers()) {
        console.error('Dummy shoppers already exist. Use --reset to replace them or --remove to delete them.');
        process.exitCode = 1;
        return;
    }

    const users = Number(arg('users') ?? 60);
    const seed = Number(arg('seed') ?? 7);
    if (!Number.isInteger(users) || users < 1 || users > 5000) throw new Error('--users must be a whole number from 1 to 5000');
    if (!Number.isInteger(seed)) throw new Error('--seed must be a whole number');

    const products = await loadSourceProducts();
    const activity = generateDummyActivity(products, { users, seed });
    const { orders, payments, reviews } = activity;
    const password = await hashPassword(DUMMY_PASSWORD);

    try {
        await withTransaction(async (tx) => {
            if (reset) {
                const removed = await removeDummyActivity(tx);
                console.log(`${dryRun ? 'Would remove' : 'Removed'} ${summary(removed)}`);
            }
            console.log(`${dryRun ? 'Would create' : 'Creating'} ${activity.users.length} shoppers, ${orders.length} orders, ${payments.length} payments, ${reviews.length} reviews (from ${products.length} products)`);
            console.log(`  orders:  ${count(orders, (o: { fulfillmentStatus: string; paymentStatus: string }) => `${o.fulfillmentStatus}/${o.paymentStatus}`)}`);
            console.log(`  reviews: ${count(reviews, (r: { status: string }) => r.status)}; ratings ${count(reviews, (r: { rating: number }) => `${r.rating}★`)}`);
            const rated = await insertDummyActivity(tx, activity, password);
            if (dryRun) throw new DryRun();
            console.log(`Done. Recalculated the rating of ${rated} products.`);
        });
    } catch (err) {
        if (err instanceof DryRun) {
            console.log('Dry run: every row was accepted; nothing was kept.');
            return;
        }
        throw err;
    }
    const sample = activity.users.find((u) => orders.some((o) => o.userId === u._id)) ?? activity.users[0];
    console.log(`Sign in as any dummy shopper, e.g. ${sample.email} / ${DUMMY_PASSWORD}`);
};

main()
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    })
    .finally(() => closeDb());
