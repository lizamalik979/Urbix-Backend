import os from 'os';
import crypto from 'crypto';
import { and, eq, lte } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { affectedRows } from '../db/tx.js';
import { isRetryableTxError } from '../db/errors.js';
import { jobLocks } from '../db/schema/infra.js';
import { logger } from '../utils/logger.js';

/**
 * Run a background job on at most one server instance at a time.
 *
 * The lock is a lease in job_locks (one row per job name): acquiring it is one conditional UPDATE that only
 * succeeds when no other instance holds an unexpired lease. Jobs get a deadline before the lease ends and must
 * stop by then, so a slow run can't overlap with the next holder. A holder that crashes simply lets its lease
 * run out.
 */

const INSTANCE = `${os.hostname()}:${process.pid}`;

export interface JobContext {
    /** True once the job should stop and leave remaining work to the next run */
    shouldStop(): boolean;
}

export type LockedRun<T> = { ran: true; result: T } | { ran: false; reason: 'locked' };

const FREE = new Date(0);

export const acquireLock = async (name: string, ttlMs: number): Promise<string | null> => {
    const owner = `${INSTANCE}:${crypto.randomUUID().slice(0, 8)}`.slice(0, 100);
    const now = new Date();
    try {
        // Make sure the job has a row (a free lease); an existing row is left as it is
        await db
            .insert(jobLocks)
            .values({ name, owner: '', lockedUntil: FREE, acquiredAt: FREE })
            .onDuplicateKeyUpdate({ set: { name } });
        // Take the lease only if it is free (expired); a held lease matches nothing
        const taken = await db
            .update(jobLocks)
            .set({ owner, lockedUntil: new Date(now.getTime() + ttlMs), acquiredAt: now })
            .where(and(eq(jobLocks.name, name), lte(jobLocks.lockedUntil, now)));
        return affectedRows(taken) === 1 ? owner : null;
    } catch (err) {
        // Another instance is creating or taking the same lease at this very moment: it gets this run
        if (isRetryableTxError(err)) return null;
        throw err;
    }
};

export const releaseLock = async (name: string, owner: string): Promise<void> => {
    // Only our own lease; if it already expired and someone else took it, leave theirs alone
    await db.update(jobLocks).set({ lockedUntil: FREE }).where(and(eq(jobLocks.name, name), eq(jobLocks.owner, owner)));
};

export const withJobLock = async <T>(
    name: string,
    { ttlMs = 10 * 60 * 1000 }: { ttlMs?: number },
    job: (ctx: JobContext) => Promise<T>
): Promise<LockedRun<T>> => {
    const owner = await acquireLock(name, ttlMs);
    if (!owner) {
        logger.debug('job.skipped', { job: name, reason: 'locked by another instance' });
        return { ran: false, reason: 'locked' };
    }
    const startedAt = Date.now();
    // Stop well before the lease runs out
    const stopAt = startedAt + ttlMs * 0.7;
    try {
        const result = await job({ shouldStop: () => Date.now() >= stopAt });
        logger.info('job.finished', { job: name, durationMs: Date.now() - startedAt, result });
        return { ran: true, result };
    } catch (err) {
        logger.error('job.failed', { job: name, durationMs: Date.now() - startedAt, err });
        throw err;
    } finally {
        await releaseLock(name, owner).catch((err: unknown) => logger.warn('job.release_failed', { job: name, err }));
    }
};
