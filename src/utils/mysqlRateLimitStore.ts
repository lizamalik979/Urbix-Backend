import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { rateLimits } from '../db/schema/infra.js';

/**
 * express-rate-limit store backed by MySQL (rate_limits), so limits are shared by every server instance.
 * The in-memory default store counts per process.
 *
 * One upsert per hit: the counter starts again at 1 once its window has passed. Expired rows are ignored and
 * deleted hourly by services/expiredRows.ts (MongoDB used a TTL index).
 */
export class MysqlRateLimitStore implements Store {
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
        return `${this.prefix}${key}`.slice(0, 255);
    }

    async increment(key: string): Promise<ClientRateLimitInfo> {
        const id = this.key(key);
        const now = new Date();
        const newReset = new Date(now.getTime() + this.windowMs);
        // ON DUPLICATE KEY UPDATE assigns left to right: `hits` must be decided while reset_time still holds
        // the old window, so it comes first
        await db
            .insert(rateLimits)
            .values({ key: id, hits: 1, resetTime: newReset })
            .onDuplicateKeyUpdate({
                set: {
                    hits: sql`IF(${rateLimits.resetTime} <= ${now}, 1, ${rateLimits.hits} + 1)`,
                    resetTime: sql`IF(${rateLimits.resetTime} <= ${now}, ${newReset}, ${rateLimits.resetTime})`,
                },
            });
        const [row] = await db
            .select({ hits: rateLimits.hits, resetTime: rateLimits.resetTime })
            .from(rateLimits)
            .where(eq(rateLimits.key, id))
            .limit(1);
        return { totalHits: row?.hits ?? 1, resetTime: row?.resetTime ?? newReset };
    }

    async decrement(key: string): Promise<void> {
        await db
            .update(rateLimits)
            .set({ hits: sql`${rateLimits.hits} - 1` })
            .where(and(eq(rateLimits.key, this.key(key)), gt(rateLimits.hits, 0)));
    }

    async resetKey(key: string): Promise<void> {
        await db.delete(rateLimits).where(eq(rateLimits.key, this.key(key)));
    }
}
