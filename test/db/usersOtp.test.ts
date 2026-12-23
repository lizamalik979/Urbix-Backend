/**
 * Email sign-up codes on MySQL (services/otp.ts): one pending code per address and purpose, the resend
 * cooldown, the attempt limit, expiry, single use. The OTP route is switched off, so the controller is
 * called directly. Delivery is replaced, so no email is sent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { useTestDatabase } from './helpers.js';
import { createTestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { otps } from '../../src/db/schema/users.js';
import { consumeOtp, issueOtp, otpDelivery } from '../../src/services/otp.js';
import { sendOtp } from '../../src/controllers/user.controller.js';
import { ApiError } from '../../src/utils/ApiError.js';

process.env.JWT_TOKEN_SECRET ||= 'test-jwt-secret';

const testDb = useTestDatabase();
const opts = { skip: testDb.skip };

/** Codes "sent" while `fn` runs. */
const captureCodes = async <T>(fn: () => Promise<T>): Promise<{ result: T; codes: string[] }> => {
    const original = otpDelivery.send;
    const codes: string[] = [];
    otpDelivery.send = async (_to, code) => { codes.push(code); };
    try {
        return { result: await fn(), codes };
    } finally {
        otpDelivery.send = original;
    }
};

const rowsFor = (target: string) => db.select().from(otps).where(eq(otps.target, target));
const statusOf = async (p: Promise<unknown>): Promise<{ status: number; message: string }> => {
    try {
        await p;
        return { status: 200, message: '' };
    } catch (err) {
        return { status: (err as ApiError).statusCode, message: (err as Error).message };
    }
};

let emailCounter = 0;
const freshEmail = () => `otp-${++emailCounter}-${Date.now()}@example.test`;

/** Calls an Express handler built with asyncHandler; resolves with the JSON reply, rejects with the error. */
const callHandler = (handler: typeof sendOtp, body: Record<string, unknown>) =>
    new Promise<{ status: number; body: { data: unknown; message: string } }>((resolve, reject) => {
        let status = 200;
        const res = {
            status(code: number) { status = code; return this; },
            json(payload: { data: unknown; message: string }) { resolve({ status, body: payload }); return this; },
            cookie() { return this; },
        } as unknown as Response;
        handler({ body, headers: {}, cookies: {} } as unknown as Request, res, (err?: unknown) => (err ? reject(err) : resolve({ status, body: { data: null, message: '' } })));
    });

test('a code is issued once per cooldown; concurrent requests send one code', opts, async () => {
    const email = freshEmail();
    const { result, codes } = await captureCodes(() =>
        Promise.all(Array.from({ length: 4 }, () => statusOf(issueOtp(email, 'register')))),
    );
    assert.equal(result.filter((r) => r.status === 200).length, 1);
    for (const r of result.filter((x) => x.status !== 200)) {
        assert.equal(r.status, 429);
        assert.match(r.message, /^Please wait \d+ seconds? before requesting a new code\.$/);
    }
    assert.equal(codes.length, 1);
    const [row] = await rowsFor(email);
    assert.equal(row.channel, 'email');
    assert.equal(row.purpose, 'register');
    assert.equal(row.attempts, 0);
    assert.notEqual(row.codeHash, codes[0], 'only a hash is stored');
    const ttlMinutes = (row.expiresAt.getTime() - row.sentAt.getTime()) / 60_000;
    assert.ok(Math.abs(ttlMinutes - 10) < 0.01, `a code lives 10 minutes, got ${ttlMinutes}`);

    // After the cooldown a new code replaces the old one (same row)
    await db.update(otps).set({ sentAt: new Date(Date.now() - 31_000), attempts: 3 }).where(eq(otps._id, row._id));
    const second = await captureCodes(() => issueOtp(email, 'register'));
    assert.equal(second.result, 30);
    const rows = await rowsFor(email);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].attempts, 0);
    assert.notEqual(rows[0].codeHash, row.codeHash);
});

test('the right code is spent once; a wrong one counts an attempt; the limit and expiry hold', opts, async () => {
    const email = freshEmail();
    const { codes } = await captureCodes(() => issueOtp(email, 'register'));
    const code = codes[0];
    const wrong = code === '000000' ? '111111' : '000000';

    const bad = await statusOf(consumeOtp(email, 'register', wrong));
    assert.deepEqual(bad, { status: 400, message: 'Incorrect code. 4 attempts left.' });
    // A code for one address never verifies another
    assert.equal((await statusOf(consumeOtp(freshEmail(), 'register', code))).status, 400);

    // Parallel uses of the right code: exactly one succeeds
    const results = await Promise.all(Array.from({ length: 3 }, () => statusOf(consumeOtp(email, 'register', code))));
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal((await rowsFor(email)).length, 0);

    // Attempts: five guesses, then even the right code is refused
    const other = freshEmail();
    const issued = await captureCodes(() => issueOtp(other, 'register'));
    const otherCode = issued.codes[0];
    const otherWrong = otherCode === '000000' ? '111111' : '000000';
    const guesses = await Promise.all(Array.from({ length: 7 }, () => statusOf(consumeOtp(other, 'register', otherWrong))));
    assert.equal(guesses.filter((g) => /Incorrect code/.test(g.message)).length, 5);
    assert.equal(guesses.filter((g) => /expired or too many attempts/.test(g.message)).length, 2);
    assert.equal((await rowsFor(other))[0].attempts, 5);
    const locked = await statusOf(consumeOtp(other, 'register', otherCode));
    assert.deepEqual(locked, { status: 400, message: 'This code has expired or too many attempts were made. Please request a new code.' });

    // Expired codes are ignored (the row may still be there until the cleanup job runs)
    const third = freshEmail();
    const thirdCodes = (await captureCodes(() => issueOtp(third, 'register'))).codes;
    await db.update(otps).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(otps.target, third));
    assert.equal((await statusOf(consumeOtp(third, 'register', thirdCodes[0]))).status, 400);
});

test('a code that could not be delivered is removed', opts, async () => {
    const original = otpDelivery.send;
    otpDelivery.send = async () => { throw new ApiError(502, "We couldn't send the email. Please try again in a moment."); };
    try {
        const email = freshEmail();
        const res = await statusOf(issueOtp(email, 'register'));
        assert.equal(res.status, 502);
        assert.equal((await rowsFor(email)).length, 0);
    } finally {
        otpDelivery.send = original;
    }
});

test('sendOtp controller: emails a code to a new address, refuses a taken one', opts, async () => {
    const email = freshEmail();
    const sent = await captureCodes(() => callHandler(sendOtp, { email, purpose: 'register' }));
    assert.equal(sent.result.body.message, 'Verification code sent');
    assert.deepEqual(sent.result.body.data, { email, resendAfter: 30 });
    assert.equal(sent.codes.length, 1);

    const u = await createTestUser();
    const taken = await statusOf(callHandler(sendOtp, { email: u.row.email, purpose: 'register' }));
    assert.equal(taken.status, 409);
    assert.equal(taken.message, 'An account already uses this email address. Sign in instead.');
});
