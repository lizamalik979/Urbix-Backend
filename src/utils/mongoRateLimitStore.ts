import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import type { mongo } from 'mongoose';
import { RateLimitHit, type RateLimitHitRow } from '../models/rateLimit.model.js';

/**
 * express-rate-limit store backed by MongoDB, so limits are shared by every server instance
 * (multiple Node processes, Render instances, Vercel functions). The in-memory default store
 * counts per process, which on serverless effectively means no limit at all.
 *
 * One atomic findOneAndUpdate per hit: the counter resets when its window has passed.
 * Rows carry a TTL on resetTime, so MongoDB cleans them up.
 */
export class MongoRateLimitStore implements Store {
    prefix: string;
    // Counters live outside this process
    localKeys = false;
    windowMs = 60 * 1000;

    constructor({ prefix = 'rl:' }: { prefix?: string } = {}) {
        this.prefix = prefix;
    }

    init(options: Options): void {
        this.windowMs = options.windowMs;
    }

    private key(key: string): string {
        return `${this.prefix}${key}`;
    }

    private get collection() {
        return RateLimitHit.collection as unknown as mongo.Collection<RateLimitHitRow>;
    }

    async increment(key: string): Promise<ClientRateLimitInfo> {
        const now = new Date();
        const newReset = new Date(now.getTime() + this.windowMs);
        const expired = { $or: [{ $not: ['$resetTime'] }, { $lte: ['$resetTime', now] }] };

        const doc: unknown = await this.collection.findOneAndUpdate(
            { _id: this.key(key) },
            [{
                $set: {
                    hits: { $cond: [expired, 1, { $add: ['$hits', 1] }] },
                    resetTime: { $cond: [expired, newReset, '$resetTime'] }
                }
            }],
            { upsert: true, returnDocument: 'after' }
        );
        // Driver v6+ returns the document; older drivers wrap it in { value }
        const wrapped = doc as { value?: RateLimitHitRow | null; hits?: number } | null;
        const row = (wrapped && wrapped.value !== undefined && wrapped.hits === undefined
            ? wrapped.value
            : doc) as RateLimitHitRow | null;
        return { totalHits: row?.hits ?? 1, resetTime: row?.resetTime ?? newReset };
    }

    async decrement(key: string): Promise<void> {
        await this.collection.updateOne(
            { _id: this.key(key), hits: { $gt: 0 } },
            { $inc: { hits: -1 } }
        );
    }

    async resetKey(key: string): Promise<void> {
        await this.collection.deleteOne({ _id: this.key(key) });
    }
}
