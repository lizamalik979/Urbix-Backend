/**
 * Two-factor authentication on MySQL: setup, verify-setup, status, login with an authenticator code or a
 * backup code (each spent once, also under parallel requests), regenerating backup codes, disabling.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { generateSync } from 'otplib';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp, type TestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { userBackupCodes, users } from '../../src/db/schema/users.js';
import { isEncrypted, isHashedCode } from '../../src/utils/secretBox.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const userRow = async (id: string) => (await db.select().from(users).where(eq(users._id, id)))[0];
const codesOf = (id: string) => db.select().from(userBackupCodes).where(eq(userBackupCodes.userId, id)).orderBy(asc(userBackupCodes.position));

/** Turns 2FA on for `u` through the API; returns the authenticator secret and the backup codes. */
const enable2FA = async (u: TestUser) => {
    const setup = await api.post('/api/v1/user/2fa/setup', {}, { token: u.token });
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const secret: string = setup.body.data.secret;
    const setupCode = generateSync({ secret });
    const verify = await api.post('/api/v1/user/2fa/verify-setup', { code: setupCode }, { token: u.token });
    assert.equal(verify.status, 200, JSON.stringify(verify.body));
    return { secret, setupCode, backupCodes: verify.body.data.backupCodes as string[] };
};

const loginTempToken = async (u: TestUser, admin = false) => {
    const res = await api.post(admin ? '/api/v1/user/admin' : '/api/v1/user/login', { email: u.row.email, password: u.password });
    assert.equal(res.body.data.requires2FA, true);
    return res.body.data.tempToken as string;
};

test('setup and verify-setup: stores the secret encrypted and 8 hashed backup codes', opts, async () => {
    const u = await createTestUser();
    const setup = await api.post('/api/v1/user/2fa/setup', {}, { token: u.token });
    assert.equal(setup.status, 200);
    assert.equal(setup.body.message, 'Scan the QR code with your authenticator app (Google Authenticator, Authy, etc.)');
    assert.match(setup.body.data.qrCode, /^data:image\/png;base64,/);
    assert.equal(setup.body.data.secret, setup.body.data.manualEntryKey);
    assert.ok(isEncrypted((await userRow(u.row._id)).twoFactorTempSecret));

    const wrong = await api.post('/api/v1/user/2fa/verify-setup', { code: '000000' }, { token: u.token });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.message, 'Invalid 6-digit code. Please verify the code in your authenticator app.');

    const ok = await api.post('/api/v1/user/2fa/verify-setup', { code: generateSync({ secret: setup.body.data.secret }) }, { token: u.token });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.twoFactorEnabled, true);
    assert.equal(ok.body.data.backupCodes.length, 8);

    const row = await userRow(u.row._id);
    assert.equal(row.twoFactorEnabled, true);
    assert.equal(row.twoFactorTempSecret, '');
    assert.ok(isEncrypted(row.twoFactorSecret));
    assert.equal(typeof row.twoFactorLastStep, 'number');
    const codes = await codesOf(u.row._id);
    assert.deepEqual(codes.map((c) => c.position), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.ok(codes.every((c) => isHashedCode(c.code) && !c.used));

    const status = await api.get('/api/v1/user/2fa/status', { token: u.token });
    assert.equal(status.status, 200);
    assert.equal(status.body.data.twoFactorEnabled, true);
    assert.equal(status.body.data.remainingBackupCodes, 8);
    assert.equal(status.body.data.user.id, u.row._id);
    assert.equal(status.body.data.user.email, u.row.email);
    assert.equal('mobile' in status.body.data.user, false);
});

test('verify-setup without a started setup is 400; setup again needs the current code or password', opts, async () => {
    const u = await createTestUser();
    const notStarted = await api.post('/api/v1/user/2fa/verify-setup', { code: '123456' }, { token: u.token });
    assert.equal(notStarted.status, 400);
    assert.equal(notStarted.body.message, '2FA setup has not been initiated. Please start setup first.');

    await enable2FA(u);
    const again = await api.post('/api/v1/user/2fa/setup', {}, { token: u.token });
    assert.equal(again.status, 400);
    assert.match(again.body.message, /already enabled/);
    const withPassword = await api.post('/api/v1/user/2fa/setup', { password: u.password }, { token: u.token });
    assert.equal(withPassword.status, 200);
});

test('login with a backup code: spent once, also when tried in parallel', opts, async () => {
    const u = await createTestUser();
    const { backupCodes } = await enable2FA(u);
    const tempToken = await loginTempToken(u);

    const ok = await api.post('/api/v1/user/2fa/verify-login', { tempToken, code: backupCodes[0], isBackupCode: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.message, 'User successfully login');
    assert.equal((jwt.verify(ok.body.data, process.env.JWT_TOKEN_SECRET!) as { id: string }).id, u.row._id);

    const reused = await api.post('/api/v1/user/2fa/verify-login', { tempToken, code: backupCodes[0], isBackupCode: true });
    assert.equal(reused.status, 400);
    assert.equal(reused.body.message, 'Invalid or already used backup code');

    const results = await Promise.all(
        Array.from({ length: 5 }, () => api.post('/api/v1/user/2fa/verify-login', { tempToken, code: backupCodes[1], isBackupCode: true })),
    );
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    const used = (await codesOf(u.row._id)).filter((c) => c.used).map((c) => c.position);
    assert.deepEqual(used, [0, 1]);

    const status = await api.get('/api/v1/user/2fa/status', { token: u.token });
    assert.equal(status.body.data.remainingBackupCodes, 6);
});

test('login with a legacy plaintext backup code upgrades every plaintext code to a hash', opts, async () => {
    const u = await createTestUser({ twoFactorEnabled: true, twoFactorSecret: 'LEGACYSECRET' });
    await db.insert(userBackupCodes).values([
        { userId: u.row._id, position: 0, code: 'abcd-1234', used: false },
        { userId: u.row._id, position: 1, code: 'efgh-5678', used: false },
    ]);
    const tempToken = await loginTempToken(u);
    const ok = await api.post('/api/v1/user/2fa/verify-login', { tempToken, code: 'ABCD1234', isBackupCode: true });
    assert.equal(ok.status, 200);
    const codes = await codesOf(u.row._id);
    assert.ok(codes.every((c) => isHashedCode(c.code)));
    assert.deepEqual(codes.map((c) => c.used), [true, false]);
    // The upgraded code still works
    const second = await api.post('/api/v1/user/2fa/verify-login', { tempToken, code: 'efgh5678', isBackupCode: true });
    assert.equal(second.status, 200);
});

test('login with an authenticator code: a used time step is refused; admin pending tokens give admin tokens', opts, async () => {
    const admin = await createTestAdmin();
    const { secret, setupCode } = await enable2FA(admin);
    const tempToken = await loginTempToken(admin, true);

    // verify-setup spent this code's time step
    const replay = await api.post('/api/v1/user/2fa/verify-login', { tempToken, code: setupCode });
    assert.equal(replay.status, 400);
    assert.match(replay.body.message, /already used 6-digit/);

    await db.update(users).set({ twoFactorLastStep: null }).where(eq(users._id, admin.row._id));
    const code = generateSync({ secret });
    const results = await Promise.all(Array.from({ length: 4 }, () => api.post('/api/v1/user/2fa/verify-login', { tempToken, code })));
    const ok = results.filter((r) => r.status === 200);
    assert.equal(ok.length, 1, 'one code, one login');
    assert.equal(ok[0].body.message, 'Admin Login Successfully');
    assert.equal((jwt.verify(ok[0].body.data, process.env.ADMIN_JWT_SECRET!) as { role: string }).role, 'admin');
});

test('verify-login: expired / wrong-purpose tokens, unknown accounts', opts, async () => {
    const bad = await api.post('/api/v1/user/2fa/verify-login', { tempToken: 'garbage', code: '123456' });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.message, '2FA verification session has expired. Please log in again.');

    const u = await createTestUser();
    const notPending = await api.post('/api/v1/user/2fa/verify-login', { tempToken: u.token, code: '123456' });
    assert.equal(notPending.status, 400);
    assert.equal(notPending.body.message, 'Invalid token purpose for 2FA verification');

    const ghost = jwt.sign({ id: '0123456789abcdef01234567', purpose: '2fa_pending' }, process.env.JWT_TOKEN_SECRET!);
    const missing = await api.post('/api/v1/user/2fa/verify-login', { tempToken: ghost, code: '123456' });
    assert.equal(missing.status, 404);

    const off = jwt.sign({ id: u.row._id, purpose: '2fa_pending' }, process.env.JWT_TOKEN_SECRET!);
    const inactive = await api.post('/api/v1/user/2fa/verify-login', { tempToken: off, code: '123456' });
    assert.equal(inactive.status, 400);
    assert.equal(inactive.body.message, 'Two-factor authentication is not active on this account');
});

test('regenerate backup codes (password) replaces the old ones; disable needs proof and clears everything', opts, async () => {
    const u = await createTestUser();
    const { backupCodes } = await enable2FA(u);
    const before = (await codesOf(u.row._id)).map((c) => c._id);

    const noProof = await api.post('/api/v1/user/2fa/regenerate-backup-codes', {}, { token: u.token });
    assert.equal(noProof.status, 400);
    const regen = await api.post('/api/v1/user/2fa/regenerate-backup-codes', { password: u.password }, { token: u.token });
    assert.equal(regen.status, 200);
    assert.equal(regen.body.message, 'New backup codes generated. Previous backup codes are now invalid.');
    assert.equal(regen.body.data.backupCodes.length, 8);
    const after = await codesOf(u.row._id);
    assert.equal(after.length, 8);
    assert.ok(after.every((c) => !before.includes(c._id)));

    const tempToken = await loginTempToken(u);
    const old = await api.post('/api/v1/user/2fa/verify-login', { tempToken, code: backupCodes[2], isBackupCode: true });
    assert.equal(old.status, 400);

    const missing = await api.post('/api/v1/user/2fa/disable', {}, { token: u.token });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.message, 'Please provide your current password or 6-digit authenticator code');
    const wrong = await api.post('/api/v1/user/2fa/disable', { password: 'nope' }, { token: u.token });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.message, 'Incorrect password');

    const off = await api.post('/api/v1/user/2fa/disable', { password: u.password }, { token: u.token });
    assert.equal(off.status, 200);
    assert.deepEqual(off.body.data, { twoFactorEnabled: false });
    const row = await userRow(u.row._id);
    assert.equal(row.twoFactorEnabled, false);
    assert.equal(row.twoFactorSecret, '');
    assert.equal((await codesOf(u.row._id)).length, 0);

    const again = await api.post('/api/v1/user/2fa/disable', { password: u.password }, { token: u.token });
    assert.equal(again.status, 400);
    assert.equal(again.body.message, 'Two-factor authentication is not currently enabled');
});
