/**
 * Job leases and rate-limit counters (was jobLock / rateLimit .model.ts). Owner: commerce area (with the jobs
 * and rate limiter that use them). Both are keyed by text, not by a MongoDB-style id.
 */
import { index, int, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { binaryVarchar, timestamp } from '../columns.js';

/** A lease on a background job, so only one instance runs it at a time (services/jobLock.ts). */
export const jobLocks = mysqlTable('job_locks', {
    name: binaryVarchar('name', { length: 100 }).primaryKey(),
    owner: varchar('owner', { length: 100 }).notNull(),
    lockedUntil: timestamp('locked_until').notNull(),
    acquiredAt: timestamp('acquired_at').notNull(),
});

/** Hit counters of the shared rate-limit store; rows past resetTime are ignored and cleaned up. */
export const rateLimits = mysqlTable(
    'rate_limits',
    {
        // KEY is a reserved word in SQL, hence the column name
        key: binaryVarchar('limit_key', { length: 255 }).primaryKey(),
        hits: int('hits').notNull().default(0),
        resetTime: timestamp('reset_time').notNull(),
    },
    (t) => [index('idx_rate_limits_reset').on(t.resetTime)],
);

export type JobLockRow = typeof jobLocks.$inferSelect;
export type RateLimitRow = typeof rateLimits.$inferSelect;
