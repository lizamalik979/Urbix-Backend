/**
 * Job leases in job_locks (services/jobLock.ts): one holder at a time, across "instances" racing for it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { jobLocks } from '../../src/db/schema/infra.js';
import { acquireLock, releaseLock, withJobLock } from '../../src/services/jobLock.js';

process.env.LOG_LEVEL = 'silent';
const testDb = useTestDatabase();
const opts = { skip: testDb.skip };

test('a held lease can not be taken; released, it can', opts, async () => {
    const owner = await acquireLock('job:a', 60_000);
    assert.ok(owner);
    assert.equal(await acquireLock('job:a', 60_000), null);
    // Only the holder can release it
    await releaseLock('job:a', 'someone-else');
    assert.equal(await acquireLock('job:a', 60_000), null);
    await releaseLock('job:a', owner);
    const next = await acquireLock('job:a', 60_000);
    assert.ok(next && next !== owner);
    const [row] = await db.select().from(jobLocks).where(eq(jobLocks.name, 'job:a'));
    assert.equal(row.owner, next);
    assert.ok(row.lockedUntil.getTime() > Date.now());
});

test('an expired lease is taken over', opts, async () => {
    const owner = await acquireLock('job:b', 60_000);
    assert.ok(owner);
    await db.update(jobLocks).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(jobLocks.name, 'job:b'));
    const next = await acquireLock('job:b', 60_000);
    assert.ok(next);
    // The old holder's release leaves the new lease alone
    await releaseLock('job:b', owner);
    assert.equal(await acquireLock('job:b', 60_000), null);
});

test('instances racing for a lease: exactly one wins', opts, async () => {
    const owners = await Promise.all(Array.from({ length: 10 }, () => acquireLock('job:race', 60_000)));
    assert.equal(owners.filter(Boolean).length, 1);
});

test('withJobLock runs the job once while it holds the lease and releases it afterwards', opts, async () => {
    let runs = 0;
    const job = async () => {
        runs += 1;
        await new Promise((r) => setTimeout(r, 50));
        return 'done';
    };
    const [a, b] = await Promise.all([withJobLock('job:c', { ttlMs: 60_000 }, job), withJobLock('job:c', { ttlMs: 60_000 }, job)]);
    assert.equal(runs, 1);
    assert.deepEqual([a, b].map((r) => r.ran).sort(), [false, true]);
    const again = await withJobLock('job:c', { ttlMs: 60_000 }, job);
    assert.deepEqual(again, { ran: true, result: 'done' });
    await assert.rejects(withJobLock('job:d', { ttlMs: 60_000 }, async () => { throw new Error('boom'); }), /boom/);
    assert.ok(await acquireLock('job:d', 1000), 'released after a failure');
});
