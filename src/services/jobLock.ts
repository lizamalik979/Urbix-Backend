import os from 'os';
import crypto from 'crypto';
import { JobLock } from '../models/jobLock.model.js';
import { logger } from '../utils/logger.js';

/**
 * Run a background job on at most one server instance at a time.
 *
 * The lock is a lease in MongoDB: acquiring it is one atomic upsert that only succeeds when no other
 * instance holds an unexpired lease. Jobs get a deadline before the lease ends and must stop by then,
 * so a slow run can't overlap with the next holder.
 */

const INSTANCE = `${os.hostname()}:${process.pid}`;

export interface JobContext {
    /** True once the job should stop and leave remaining work to the next run */
    shouldStop(): boolean;
}

export type LockedRun<T> = { ran: true; result: T } | { ran: false; reason: 'locked' };

const isDuplicateKey = (err: unknown) => Boolean(err && typeof err === 'object' && (err as { code?: number }).code === 11000);

export const acquireLock = async (name: string, ttlMs: number): Promise<string | null> => {
    const owner = `${INSTANCE}:${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date();
    try {
        // Matches only a free (expired) lease; if the lease is held the upsert tries to insert the same
        // _id and fails with a duplicate key, which means another instance has it
        const doc = await JobLock.findOneAndUpdate(
            { _id: name, lockedUntil: { $lte: now } },
            { $set: { owner, lockedUntil: new Date(now.getTime() + ttlMs), acquiredAt: now } },
            { upsert: true, returnDocument: 'after' }
        ).lean();
        return doc?.owner === owner ? owner : null;
    } catch (err) {
        if (isDuplicateKey(err)) return null;
        throw err;
    }
};

export const releaseLock = async (name: string, owner: string): Promise<void> => {
    // Only our own lease; if it already expired and someone else took it, leave theirs alone
    await JobLock.updateOne({ _id: name, owner }, { $set: { lockedUntil: new Date(0) } });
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
