/**
 * Auth middleware on MySQL: the account behind a token is looked up in `users`, logged-out tokens in
 * `token_blacklist`, and the token version must match. Uses routes whose guards answer before any handler runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp } from './http.js';
import { db } from '../../src/db/pool.js';
import { users } from '../../src/db/schema/users.js';
import { blacklistToken } from '../../src/utils/tokenBlacklist.js';
import { generateJwtToken } from '../../src/services/authTokens.js';
import { newId } from '../../src/db/ids.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

// Shopper-only route: authUser, then restrictRoles(['admin']) answers 403 for an admin
const SHOPPER_ONLY = '/api/v1/user/addresses/add';
// Admin-only route: adminAuth answers 403 for a shopper
const ADMIN_ONLY = '/api/v1/user/all';

test('no token: 401', opts, async () => {
    const res = await api.post(SHOPPER_ONLY, {});
    assert.equal(res.status, 401);
});

test('an admin token is resolved from MySQL and reaches the role guard', opts, async () => {
    const admin = await createTestAdmin();
    const res = await api.post(SHOPPER_ONLY, {}, { token: admin.token });
    assert.equal(res.status, 403);
    assert.match(res.body.message, /Admins do not/);
});

test('a shopper is refused by admin routes', opts, async () => {
    const shopper = await createTestUser();
    const res = await api.get(ADMIN_ONLY, { token: shopper.adminToken });
    assert.equal(res.status, 403);
    assert.match(res.body.message, /Admin role required/);
});

test('a logged-out token is refused, until it would have expired anyway', opts, async () => {
    const admin = await createTestAdmin();
    await blacklistToken(admin.token);
    await blacklistToken(admin.token); // twice: the upsert keeps one row
    const res = await api.post(SHOPPER_ONLY, {}, { token: admin.token });
    assert.equal(res.status, 401);
    assert.match(res.body.message, /logged out/);
});

test('a bumped token version signs the old token out', opts, async () => {
    const admin = await createTestAdmin();
    await db.update(users).set({ tokenVersion: 1 }).where(eq(users._id, admin.row._id));
    const res = await api.post(SHOPPER_ONLY, {}, { token: admin.token });
    assert.equal(res.status, 401);
    assert.match(res.body.message, /no longer valid/);
});

test('a token for an account that does not exist is refused', opts, async () => {
    const token = generateJwtToken({ _id: newId(), email: 'gone@example.test', role: 'admin', tokenVersion: 0 });
    const res = await api.post(SHOPPER_ONLY, {}, { token });
    assert.equal(res.status, 401);
    assert.match(res.body.message, /no longer exists/);
});

test('a duplicate email is a 409 naming the field (MySQL duplicate-key handling)', opts, async () => {
    const { errorMiddleware } = await import('../../src/middlewares/error.middleware.js');
    const a = await createTestUser();
    let caught: unknown;
    try {
        await createTestUser({ email: a.row.email });
    } catch (err) {
        caught = err;
    }
    assert.ok(caught, 'the second insert must fail');
    let status = 0;
    let json: { message?: string } = {};
    const res = { status(code: number) { status = code; return this; }, json(body: object) { json = body; return this; } };
    errorMiddleware(caught, {} as never, res as never, () => undefined);
    assert.equal(status, 409);
    assert.equal(json.message, 'Email already exists');
});
