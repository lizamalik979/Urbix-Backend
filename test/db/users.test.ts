/**
 * Accounts on MySQL: sign-up, login, admin login (env super admin included), logout, password reset,
 * profile, and the admin user management routes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { passwordResets, userAddresses, userBackupCodes, userWishlist, users } from '../../src/db/schema/users.js';
import { cartItems } from '../../src/db/schema/commerce.js';
import { issuePasswordReset } from '../../src/services/passwordReset.js';

// The env super admin (a unique address, so no other test's account collides)
const SUPER_EMAIL = `owner-${process.pid}@example.test`;
process.env.ADMIN_EMAIL = SUPER_EMAIL;
process.env.ADMIN_PASSWORD = 'Sup3r!Admin#Pass';
// Mail goes to a closed port: every send fails fast (no network, no console fallback)
process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = '9';
process.env.SMTP_USER = 'nobody';
process.env.SMTP_PASS = 'nothing';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const STRONG = 'Str0ng!Pass';
const userRow = async (id: string) => (await db.select().from(users).where(eq(users._id, id)))[0];
const HIDDEN = ['password', 'twoFactorSecret', 'twoFactorTempSecret', 'twoFactorBackupCodes', 'twoFactorLastStep', 'tokenVersion'];

// ---------------------------------------------------------------- register

test('register: creates the account (email lowercased, password hashed) and returns a token', opts, async () => {
    const res = await api.post('/api/v1/user/register', { name: '  Asha  ', email: '  Asha.Reg@Example.TEST ', password: STRONG, mobile: '98765 43210' });
    assert.equal(res.status, 201);
    assert.equal(res.body.message, 'User Registered Successfully');
    const claims = jwt.decode(res.body.data) as { id: string; email: string; role: string; tv: number };
    assert.equal(claims.email, 'asha.reg@example.test');
    assert.equal(claims.role, 'user');
    assert.equal(claims.tv, 0);
    const row = await userRow(claims.id);
    assert.equal(row.name, 'Asha');
    assert.equal(row.email, 'asha.reg@example.test');
    assert.equal(row.phone, '+919876543210');
    assert.equal(row.mobile, null);
    assert.equal(row.emailVerified, false);
    assert.ok(await bcrypt.compare(STRONG, row.password!));

    // The token works on a signed-in route
    const profile = await api.get('/api/v1/user/profile', { token: res.body.data });
    assert.equal(profile.status, 200);
});

test('register: a taken email (any case) and the super admin email are 409', opts, async () => {
    const existing = await createTestUser();
    const dup = await api.post('/api/v1/user/register', { name: 'B', email: existing.row.email!.toUpperCase(), password: STRONG });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.message, 'An account already uses this email address. Sign in instead.');

    const reserved = await api.post('/api/v1/user/register', { name: 'B', email: SUPER_EMAIL, password: STRONG });
    assert.equal(reserved.status, 409);
    assert.equal(reserved.body.message, "This email address can't be used to register");
});

test('register: validation errors are 400 (weak password, bad mobile)', opts, async () => {
    const weak = await api.post('/api/v1/user/register', { name: 'C', email: 'weak@example.test', password: 'password' });
    assert.equal(weak.status, 400);
    const mobile = await api.post('/api/v1/user/register', { name: 'C', email: 'mob@example.test', password: STRONG, mobile: '12345' });
    assert.equal(mobile.status, 400);
    assert.equal(mobile.body.message, 'Enter a valid 10-digit Indian mobile number');
});

test('register: parallel sign-ups with one email create one account', opts, async () => {
    const email = `race-${newId()}@example.test`;
    const results = await Promise.all(
        Array.from({ length: 6 }, () => api.post('/api/v1/user/register', { name: 'Race', email, password: STRONG })),
    );
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    for (const r of results.filter((x) => x.status !== 201)) {
        assert.equal(r.status, 409);
        assert.equal(r.body.message, 'An account already uses this email address. Sign in instead.');
    }
    assert.equal((await db.select().from(users).where(eq(users.email, email))).length, 1);
});

// ---------------------------------------------------------------- login / logout

test('login: right password gives a storefront token; wrong or unknown is 401', opts, async () => {
    const u = await createTestUser();
    const ok = await api.post('/api/v1/user/login', { email: u.row.email, password: u.password });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.message, 'User successfully login');
    assert.equal((jwt.verify(ok.body.data, process.env.JWT_TOKEN_SECRET!) as { id: string }).id, u.row._id);

    const wrong = await api.post('/api/v1/user/login', { email: u.row.email, password: 'nope' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.message, 'Invalid email or password');
    const unknown = await api.post('/api/v1/user/login', { email: 'nobody@example.test', password: 'x' });
    assert.equal(unknown.status, 401);
});

test('login: an account with 2FA gets a pending token instead', opts, async () => {
    const u = await createTestUser({ twoFactorEnabled: true, twoFactorSecret: 'x' });
    const res = await api.post('/api/v1/user/login', { email: u.row.email, password: u.password });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.requires2FA, true);
    const claims = jwt.decode(res.body.data.tempToken) as { purpose: string; isAdmin: boolean; id: string };
    assert.equal(claims.purpose, '2fa_pending');
    assert.equal(claims.isAdmin, false);
    assert.equal(claims.id, u.row._id);
});

test('logout: blacklists the token; without one it is 400', opts, async () => {
    const u = await createTestUser();
    const none = await api.post('/api/v1/user/logout');
    assert.equal(none.status, 400);
    assert.equal(none.body.message, 'Token is required for logout');

    const out = await api.post('/api/v1/user/logout', undefined, { token: u.token });
    assert.equal(out.status, 200);
    assert.equal(out.body.message, 'User logged out successfully');
    const after = await api.get('/api/v1/user/profile', { token: u.token });
    assert.equal(after.status, 401);
});

// ---------------------------------------------------------------- admin login

test('admin login: admins get an admin token; shoppers 403; wrong password 401', opts, async () => {
    const admin = await createTestAdmin();
    const ok = await api.post('/api/v1/user/admin', { email: admin.row.email, password: admin.password });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.message, 'Admin Login Successfully');
    const claims = jwt.verify(ok.body.data, process.env.ADMIN_JWT_SECRET!) as { id: string; role: string; name: string };
    assert.equal(claims.id, admin.row._id);
    assert.equal(claims.role, 'admin');

    const shopper = await createTestUser();
    const denied = await api.post('/api/v1/user/admin', { email: shopper.row.email, password: shopper.password });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.message, 'Access denied: Account is not registered as an admin');

    const wrong = await api.post('/api/v1/user/admin', { email: admin.row.email, password: 'bad' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.message, 'Invalid Admin Credentials');
});

test('admin login: the env super admin reclaims a squatted account (role, password, 2FA, cart, sessions)', opts, async () => {
    const squatter = await createTestUser({ email: SUPER_EMAIL, twoFactorEnabled: true, twoFactorSecret: 'secret' });
    await db.insert(userBackupCodes).values({ userId: squatter.row._id, position: 0, code: 'ABCD1234', used: false });
    await db.insert(cartItems).values({ userId: squatter.row._id, productId: newId(), label: 'M', quantity: 2 });

    const res = await api.post('/api/v1/user/admin', { email: SUPER_EMAIL, password: process.env.ADMIN_PASSWORD });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Admin Login Successfully');

    const row = await userRow(squatter.row._id);
    assert.equal(row.role, 'admin');
    assert.equal(row.name, 'Super Admin');
    assert.equal(row.tokenVersion, 1);
    assert.equal(row.twoFactorEnabled, false);
    assert.equal(row.twoFactorSecret, '');
    assert.ok(await bcrypt.compare(process.env.ADMIN_PASSWORD!, row.password!));
    assert.equal((await db.select().from(userBackupCodes).where(eq(userBackupCodes.userId, row._id))).length, 0);
    assert.equal((await db.select().from(cartItems).where(eq(cartItems.userId, row._id))).length, 0);
    // The squatter's session no longer works; the new token does
    assert.equal((await api.get('/api/v1/user/profile', { token: squatter.token })).status, 401);
    assert.equal((await api.get('/api/v1/user/all', { token: res.body.data })).status, 200);

    // Logging in again changes nothing more
    const again = await api.post('/api/v1/user/admin', { email: SUPER_EMAIL, password: process.env.ADMIN_PASSWORD });
    assert.equal(again.status, 200);
    assert.equal((await userRow(squatter.row._id)).tokenVersion, 1);
    await db.delete(users).where(eq(users._id, squatter.row._id));
});

test('admin login: the env super admin account is created on first login, once under parallel logins', opts, async () => {
    await db.delete(users).where(eq(users.email, SUPER_EMAIL));
    const results = await Promise.all(
        Array.from({ length: 4 }, () => api.post('/api/v1/user/admin', { email: SUPER_EMAIL, password: process.env.ADMIN_PASSWORD })),
    );
    for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
    const rows = await db.select().from(users).where(eq(users.email, SUPER_EMAIL));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].role, 'admin');
    assert.equal(rows[0].name, 'Super Admin');
    assert.equal(rows[0].tokenVersion, 0);
});

// ---------------------------------------------------------------- password reset

test('forgot password: same reply for unknown and known emails; an unsent link is discarded', opts, async () => {
    const unknown = await api.post('/api/v1/user/password/forgot', { email: 'ghost@example.test' });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.message, "If an account uses this email address, we've sent it a link to reset the password.");

    const u = await createTestUser();
    const known = await api.post('/api/v1/user/password/forgot', { email: u.row.email });
    assert.equal(known.status, 200);
    assert.equal(known.body.message, unknown.body.message);
    // Mail can't be sent in this test: the link must not be left behind
    assert.equal((await db.select().from(passwordResets).where(eq(passwordResets.userId, u.row._id))).length, 0);
});

test('reset password: sets the new password, signs out every session, and works once', opts, async () => {
    const u = await createTestUser();
    const first = await issuePasswordReset(u.row._id);
    const token = await issuePasswordReset(u.row._id); // replaces the first link
    assert.equal((await db.select().from(passwordResets).where(eq(passwordResets.userId, u.row._id))).length, 1);

    const stale = await api.post('/api/v1/user/password/reset', { token: first, password: 'N3w!Password' });
    assert.equal(stale.status, 400);
    assert.equal(stale.body.message, 'This reset link has expired or has already been used. Please request a new one.');

    const ok = await api.post('/api/v1/user/password/reset', { token, password: 'N3w!Password' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.message, 'Your password has been reset. Sign in with your new password.');
    const row = await userRow(u.row._id);
    assert.equal(row.tokenVersion, 1);
    assert.ok(await bcrypt.compare('N3w!Password', row.password!));
    assert.equal((await api.get('/api/v1/user/profile', { token: u.token })).status, 401);
    assert.equal((await api.post('/api/v1/user/login', { email: u.row.email, password: 'N3w!Password' })).status, 200);

    const reused = await api.post('/api/v1/user/password/reset', { token, password: 'An0ther!Pass' });
    assert.equal(reused.status, 400);
});

test('reset password: an expired link is refused; parallel uses of one link succeed once', opts, async () => {
    const u = await createTestUser();
    const expired = await issuePasswordReset(u.row._id);
    await db.update(passwordResets).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(passwordResets.userId, u.row._id));
    const res = await api.post('/api/v1/user/password/reset', { token: expired, password: 'N3w!Password' });
    assert.equal(res.status, 400);

    const token = await issuePasswordReset(u.row._id);
    const results = await Promise.all(
        Array.from({ length: 5 }, () => api.post('/api/v1/user/password/reset', { token, password: 'N3w!Password' })),
    );
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal((await userRow(u.row._id)).tokenVersion, 1);
});

// ---------------------------------------------------------------- profile

test('profile: own profile in the old document shape, hidden fields left out', opts, async () => {
    const u = await createTestUser({ phone: '12345', pincode: '400050' });
    const productA = newId();
    const productB = newId();
    await db.insert(userWishlist).values([{ userId: u.row._id, productId: productA }, { userId: u.row._id, productId: productB }]);
    const addressId = newId();
    await db.insert(userAddresses).values({
        _id: addressId, userId: u.row._id, position: 0, firstName: 'A', phone: '9876543210', street: 'S', city: 'C', state: 'St', zipcode: '400050', isDefault: true,
    });
    await db.insert(cartItems).values([
        { userId: u.row._id, productId: productB, label: 'M', quantity: 2 },
        { userId: u.row._id, productId: productA, label: 'L', quantity: 1 },
        { userId: u.row._id, productId: productB, label: 'S', quantity: 3 },
    ]);

    const res = await api.get('/api/v1/user/profile', { token: u.token });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'User profile fetched successfully');
    const p = res.body.data;
    assert.equal(p._id, u.row._id);
    assert.equal(p.email, u.row.email);
    assert.equal(p.role, 'user');
    assert.equal(p.phone, '12345');
    assert.equal(p.pincode, '400050');
    assert.equal(p.emailVerified, true);
    assert.equal(p.whatsappOptIn, false);
    assert.equal(p.twoFactorEnabled, false);
    assert.equal('mobile' in p, false, 'absent mobile is left out');
    assert.deepEqual(p.wishlist, [productA, productB]);
    assert.equal(p.addresses.length, 1);
    assert.equal(p.addresses[0]._id, addressId);
    assert.equal(p.addresses[0].isDefault, true);
    assert.equal(p.addresses[0].country, 'India');
    assert.deepEqual(p.cartData, { [productB]: { M: 2, S: 3 }, [productA]: { L: 1 } });
    assert.deepEqual(Object.keys(p.cartData), [productB, productA]);
    assert.match(p.createdAt, /^\d{4}-\d\d-\d\dT/);
    for (const key of HIDDEN) assert.equal(key in p, false, `${key} must not be sent`);
});

test("profile: a shopper can't read or change someone else's; admins can; bad and unknown ids", opts, async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const admin = await createTestAdmin();

    const other = await api.get(`/api/v1/user/profile/${b.row._id}`, { token: a.token });
    assert.equal(other.status, 403);
    const otherUpdate = await api.put(`/api/v1/user/profile/${b.row._id}`, { name: 'X' }, { token: a.token });
    assert.equal(otherUpdate.status, 403);

    const asAdmin = await api.get(`/api/v1/user/profile/${b.row._id}`, { token: admin.token });
    assert.equal(asAdmin.status, 200);
    assert.equal(asAdmin.body.data._id, b.row._id);

    const bad = await api.get('/api/v1/user/profile/not-an-id', { token: admin.token });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.message, 'Valid User ID is required');
    const unknown = await api.get(`/api/v1/user/profile/${newId()}`, { token: admin.token });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.message, 'User not found');
});

test("profile update: name and phone; a shopper's role in the body is ignored", opts, async () => {
    const u = await createTestUser();
    const res = await api.post('/api/v1/user/update-profile', { name: ' New Name ', phone: '+91 98765 43210', role: 'admin' }, { token: u.token });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'User profile updated successfully');
    assert.equal(res.body.data.name, 'New Name');
    assert.equal(res.body.data.phone, '+91 98765 43210');
    assert.equal(res.body.data.role, 'user');
    for (const key of HIDDEN) assert.equal(key in res.body.data, false);
    const row = await userRow(u.row._id);
    assert.equal(row.role, 'user');
    assert.equal(row.tokenVersion, 0);
    // The token still works (no role change)
    assert.equal((await api.get('/api/v1/user/profile', { token: u.token })).status, 200);

    const invalid = await api.post('/api/v1/user/update-profile', { phone: 'abc' }, { token: u.token });
    assert.equal(invalid.status, 400);
});

// ---------------------------------------------------------------- admin user management

test('admin role change: bumps the token version (signs the user out); guards for self and super admin', opts, async () => {
    const admin = await createTestAdmin();
    const u = await createTestUser();
    const res = await api.post('/api/v1/user/role', { userId: u.row._id, role: 'admin' }, { token: admin.adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.role, 'admin');
    const row = await userRow(u.row._id);
    assert.equal(row.role, 'admin');
    assert.equal(row.tokenVersion, 1);
    assert.equal((await api.get('/api/v1/user/profile', { token: u.token })).status, 401);

    const self = await api.post('/api/v1/user/role', { userId: admin.row._id, role: 'user' }, { token: admin.adminToken });
    assert.equal(self.status, 400);
    assert.equal(self.body.message, "You can't remove your own admin role");

    await db.delete(users).where(eq(users.email, SUPER_EMAIL));
    const superAdmin = await createTestAdmin({ email: SUPER_EMAIL });
    const demote = await api.post('/api/v1/user/role', { userId: superAdmin.row._id, role: 'user' }, { token: admin.adminToken });
    assert.equal(demote.status, 403);
    assert.equal(demote.body.message, 'The primary Super Admin account must stay an admin');
    assert.equal((await userRow(superAdmin.row._id)).role, 'admin');

    const missing = await api.post('/api/v1/user/role', { userId: newId(), role: 'user' }, { token: admin.adminToken });
    assert.equal(missing.status, 404);
    const shopper = await createTestUser();
    assert.equal((await api.post('/api/v1/user/role', { userId: u.row._id, role: 'user' }, { token: shopper.adminToken })).status, 403);
});

test('admin create user: 201 with the safe shape; duplicates and the reserved email are 409', opts, async () => {
    const admin = await createTestAdmin();
    const email = `created-${newId()}@example.test`;
    const res = await api.post('/api/v1/user/create', { name: 'Staff', email: email.toUpperCase(), password: STRONG, role: 'admin', phone: '12345' }, { token: admin.adminToken });
    assert.equal(res.status, 201);
    assert.equal(res.body.message, "User created successfully with role 'admin'");
    assert.equal(res.body.data.email, email);
    assert.equal(res.body.data.role, 'admin');
    assert.deepEqual(res.body.data.cartData, {});
    assert.deepEqual(res.body.data.wishlist, []);
    assert.deepEqual(res.body.data.addresses, []);
    for (const key of HIDDEN) assert.equal(key in res.body.data, false);
    const row = await userRow(res.body.data._id);
    assert.ok(await bcrypt.compare(STRONG, row.password!));

    const dup = await api.post('/api/v1/user/create', { name: 'Staff', email, password: STRONG }, { token: admin.adminToken });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.message, 'User with this email already exists');
    const reserved = await api.post('/api/v1/user/create', { name: 'Staff', email: SUPER_EMAIL, password: STRONG }, { token: admin.adminToken });
    assert.equal(reserved.status, 409);
    assert.equal(reserved.body.message, 'This email is reserved for the Super Admin login');
});

test('admin user list: search (escaped LIKE), role tab, counts, newest first, pages', opts, async () => {
    await testDb.truncate('cart_items', 'user_wishlist', 'user_addresses', 'user_backup_codes', 'users');
    const admin = await createTestAdmin({ name: 'Zed Admin' });
    const base = Date.now() - 100_000;
    const made: string[] = [];
    for (let i = 0; i < 5; i++) {
        const u = await createTestUser({ name: `Shopper ${i}`, email: `list-${i}@shop.test`, createdAt: new Date(base + i * 1000) });
        made.push(u.row._id);
    }
    const pct = await createTestUser({ name: '100% Cotton Fan', email: 'pct@shop.test', createdAt: new Date(base - 5000) });
    await db.insert(cartItems).values({ userId: made[0], productId: newId(), label: 'M', quantity: 1 });

    const all = await api.get('/api/v1/user/all?limit=2', { token: admin.adminToken });
    assert.equal(all.status, 200);
    assert.equal(all.body.message, 'Users fetched successfully');
    assert.deepEqual(all.body.data.counts, { all: 7, user: 6, admin: 1 });
    assert.equal(all.body.data.total, 7);
    assert.equal(all.body.data.totalPages, 4);
    assert.equal(all.body.data.currentPage, 1);
    assert.equal(all.body.data.pageSize, 2);
    // Newest first: the admin was created last (now), then Shopper 4
    assert.deepEqual(all.body.data.users.map((u: { name: string }) => u.name), ['Zed Admin', 'Shopper 4']);
    for (const u of all.body.data.users) {
        assert.equal('cartData' in u, false, 'the admin list leaves the cart out');
        assert.ok(Array.isArray(u.wishlist) && Array.isArray(u.addresses));
        for (const key of HIDDEN) assert.equal(key in u, false);
    }

    const page3 = await api.get('/api/v1/user/all?limit=2&page=3', { token: admin.adminToken });
    assert.deepEqual(page3.body.data.users.map((u: { name: string }) => u.name), ['Shopper 1', 'Shopper 0']);

    const search = await api.get('/api/v1/user/all?search=SHOP.TEST&role=user', { token: admin.adminToken });
    assert.equal(search.body.data.total, 6);
    assert.deepEqual(search.body.data.counts, { all: 6, user: 6, admin: 0 });

    // % is a literal character, not a wildcard
    const literal = await api.get(`/api/v1/user/all?search=${encodeURIComponent('100%')}`, { token: admin.adminToken });
    assert.deepEqual(literal.body.data.users.map((u: { _id: string }) => u._id), [pct.row._id]);
    const underscore = await api.get('/api/v1/user/all?search=list_', { token: admin.adminToken });
    assert.equal(underscore.body.data.total, 0);

    const adminsOnly = await api.get('/api/v1/user/all?role=admin', { token: admin.adminToken });
    assert.equal(adminsOnly.body.data.total, 1);
    assert.equal(adminsOnly.body.data.counts.all, 7);

    const tooDeep = await api.get('/api/v1/user/all?limit=100&page=51', { token: admin.adminToken });
    assert.equal(tooDeep.status, 400);
    assert.equal(tooDeep.body.message, 'page can be at most 50 with limit=100');
});

test('admin delete user: removes the account and its lists; guards for self, super admin, bad and unknown ids', opts, async () => {
    const admin = await createTestAdmin();
    const u = await createTestUser();
    await db.insert(userWishlist).values({ userId: u.row._id, productId: newId() });
    await db.insert(cartItems).values({ userId: u.row._id, productId: newId(), label: 'M', quantity: 1 });
    await db.insert(userAddresses).values({ userId: u.row._id, position: 0, firstName: 'A', phone: '9876543210', street: 'S', city: 'C', state: 'St', zipcode: '400050', isDefault: true });

    const res = await api.post('/api/v1/user/delete', { userId: u.row._id }, { token: admin.adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'User deleted successfully');
    assert.equal(await userRow(u.row._id), undefined);
    assert.equal((await db.select().from(cartItems).where(eq(cartItems.userId, u.row._id))).length, 0);
    assert.equal((await db.select().from(userWishlist).where(eq(userWishlist.userId, u.row._id))).length, 0);
    assert.equal((await db.select().from(userAddresses).where(eq(userAddresses.userId, u.row._id))).length, 0);
    assert.equal((await api.get('/api/v1/user/profile', { token: u.token })).status, 401);

    const self = await api.delete(`/api/v1/user/${admin.row._id}`, undefined, { token: admin.adminToken });
    assert.equal(self.status, 400);
    assert.equal(self.body.message, 'Security restriction: Admins cannot delete their own account');

    const unknown = await api.delete(`/api/v1/user/${newId()}`, undefined, { token: admin.adminToken });
    assert.equal(unknown.status, 404);
    const bad = await api.delete('/api/v1/user/xyz', undefined, { token: admin.adminToken });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.message, 'Valid User ID is required');

    await db.delete(users).where(eq(users.email, SUPER_EMAIL));
    const superAdmin = await createTestAdmin({ email: SUPER_EMAIL });
    const protectedRes = await api.post('/api/v1/user/delete', { id: superAdmin.row._id }, { token: admin.adminToken });
    assert.equal(protectedRes.status, 403);
    assert.equal(protectedRes.body.message, 'Protected account: Cannot delete the Primary Super Admin account');
    assert.ok(await userRow(superAdmin.row._id));
    // Uppercase ids are the same account
    const upper = await api.delete(`/api/v1/user/${superAdmin.row._id.toUpperCase()}`, undefined, { token: admin.adminToken });
    assert.equal(upper.status, 403);

    const shopper = await createTestUser();
    assert.equal((await api.post('/api/v1/user/delete', { userId: admin.row._id }, { token: shopper.adminToken })).status, 403);
});
