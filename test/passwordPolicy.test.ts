import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { passwordStrengthError } from '../src/utils/passwordPolicy.js';
import { registerBody, resetPasswordBody, loginBody } from '../src/middlewares/schemas.js';

const run = (middleware: typeof registerBody, body: Record<string, unknown>) => {
    let passed = false;
    middleware({ body } as Request, {} as Response, () => { passed = true; });
    return passed;
};

describe('password strength', () => {
    test('accepts a strong password', () => {
        assert.equal(passwordStrengthError('Str0ng!Pass'), null);
    });

    test('names everything a weak password is missing, in one message', () => {
        assert.equal(
            passwordStrengthError('abc'),
            'Password must have at least 8 characters, an uppercase letter, a number and a special character (e.g. ! @ # $ %)'
        );
        assert.equal(passwordStrengthError('Password123'), 'Password must have a special character (e.g. ! @ # $ %)');
        assert.equal(passwordStrengthError('Pass word1!'), 'Password must have no spaces');
    });

    test('rejects an over-long password', () => {
        assert.match(passwordStrengthError(`Aa1!${'x'.repeat(200)}`) ?? '', /at most 128/);
    });
});

describe('routes that set a password', () => {
    const token = 'a'.repeat(64);

    test('sign-up and reset reject a weak password with a 400', () => {
        assert.throws(() => run(registerBody, { name: 'Asha', email: 'asha@example.com', password: 'password' }),
            (err: { statusCode?: number; message?: string }) => err.statusCode === 400 && /uppercase/.test(err.message ?? ''));
        assert.throws(() => run(resetPasswordBody, { token, password: 'password1' }), /special character/);
    });

    test('sign-up and reset accept a strong password', () => {
        assert.ok(run(registerBody, { name: 'Asha', email: 'asha@example.com', password: 'Str0ng!Pass' }));
        assert.ok(run(resetPasswordBody, { token, password: 'Str0ng!Pass' }));
    });

    test('login still accepts an older, weaker password', () => {
        assert.ok(run(loginBody, { email: 'asha@example.com', password: 'oldpass' }));
    });
});
