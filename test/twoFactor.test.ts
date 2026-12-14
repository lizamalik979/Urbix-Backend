import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateSync } from 'otplib';
import { encryptSecret, decryptSecret, openSecret, hashBackupCode, backupCodeMatches } from '../src/utils/secretBox.js';
import { matchTOTPCode, normalizeBackupCode, createTOTPSecret } from '../src/utils/totp.js';

const ENV_KEYS = ['TWO_FACTOR_ENCRYPTION_KEY', 'TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS', 'JWT_TOKEN_SECRET'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

const setEnv = (values: Partial<Record<(typeof ENV_KEYS)[number], string>>) => {
    for (const key of ENV_KEYS) {
        if (values[key] === undefined) delete process.env[key];
        else process.env[key] = values[key];
    }
};

afterEach(() => {
    for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
    }
});

describe('2FA encryption keys', () => {
    test('a secret encrypted with the JWT-derived key still opens after a dedicated key is set', () => {
        setEnv({ JWT_TOKEN_SECRET: 'jwt-secret' });
        const stored = encryptSecret('JBSWY3DPEHPK3PXP');

        setEnv({ JWT_TOKEN_SECRET: 'jwt-secret', TWO_FACTOR_ENCRYPTION_KEY: 'dedicated-key' });
        assert.deepEqual(openSecret(stored), { plain: 'JBSWY3DPEHPK3PXP', stale: true });
        // Re-encrypted with the dedicated key, it is current
        assert.deepEqual(openSecret(encryptSecret('JBSWY3DPEHPK3PXP')), { plain: 'JBSWY3DPEHPK3PXP', stale: false });
    });

    test('a replaced dedicated key keeps working once listed as previous', () => {
        setEnv({ JWT_TOKEN_SECRET: 'jwt-secret', TWO_FACTOR_ENCRYPTION_KEY: 'old-key' });
        const stored = encryptSecret('SECRET');
        const code = hashBackupCode('ABCD1234');

        setEnv({ JWT_TOKEN_SECRET: 'jwt-secret', TWO_FACTOR_ENCRYPTION_KEY: 'new-key' });
        assert.throws(() => decryptSecret(stored));
        assert.equal(backupCodeMatches('ABCD1234', code, normalizeBackupCode), false);

        setEnv({ JWT_TOKEN_SECRET: 'jwt-secret', TWO_FACTOR_ENCRYPTION_KEY: 'new-key', TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS: 'other, old-key' });
        assert.equal(decryptSecret(stored), 'SECRET');
        assert.equal(backupCodeMatches('ABCD1234', code, normalizeBackupCode), true);
        assert.equal(backupCodeMatches('ABCD1235', code, normalizeBackupCode), false);
    });

    test('legacy plaintext is accepted and reported as stale', () => {
        setEnv({ JWT_TOKEN_SECRET: 'jwt-secret' });
        assert.deepEqual(openSecret('PLAINSECRET'), { plain: 'PLAINSECRET', stale: true });
        assert.equal(backupCodeMatches('ABCD1234', 'abcd-1234', normalizeBackupCode), true);
    });
});

describe('authenticator codes', () => {
    test('a code is rejected once its time step has been used', () => {
        const secret = createTOTPSecret();
        const code = generateSync({ secret });
        const step = matchTOTPCode(code, secret);
        assert.equal(typeof step, 'number');
        assert.equal(matchTOTPCode(code, secret, (step as number) - 1), step);
        assert.equal(matchTOTPCode(code, secret, step), null);
    });

    test('a wrong code matches nothing', () => {
        const secret = createTOTPSecret();
        const code = generateSync({ secret });
        const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
        assert.equal(matchTOTPCode(wrong, secret), null);
    });
});
