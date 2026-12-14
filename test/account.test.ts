import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { addressAddBody, addressUpdateBody, wishlistBody } from '../src/middlewares/schemas.js';

/** Runs a body validator: whether it passed, the cleaned body, and the error it raised otherwise. */
const run = (middleware: typeof addressAddBody, body: Record<string, unknown>) => {
    const req = { body } as Request;
    let passed = false;
    let error: unknown = null;
    try {
        middleware(req, {} as Response, (err?: unknown) => {
            if (err) error = err;
            else passed = true;
        });
    } catch (err) {
        error = err;
    }
    return { passed, body: req.body as Record<string, unknown>, error };
};

const ADDRESS = {
    firstName: 'Priya',
    phone: '9876543210',
    street: 'Flat 402, Sea Breeze Apartments, Carter Road',
    city: 'Mumbai',
    state: 'Maharashtra',
    zipcode: '400050'
};

describe('address book bodies', () => {
    test('accepts a complete address and fills in the defaults', () => {
        const { passed, body } = run(addressAddBody, { ...ADDRESS });
        assert.equal(passed, true);
        assert.equal(body.label, 'Home');
        assert.equal(body.country, 'India');
        assert.equal(body.isDefault, false);
        assert.equal(body.lastName, '');
    });

    test('rejects a missing street and a 5-digit PIN code', () => {
        const { passed } = run(addressAddBody, { ...ADDRESS, street: '', zipcode: '40005' });
        assert.equal(passed, false);
    });

    test('rejects an unknown label', () => {
        assert.equal(run(addressAddBody, { ...ADDRESS, label: 'Holiday home' }).passed, false);
    });

    test('update needs the address id', () => {
        assert.equal(run(addressUpdateBody, { ...ADDRESS }).passed, false);
        assert.equal(run(addressUpdateBody, { ...ADDRESS, addressId: '64b7f0c2a1b2c3d4e5f60718' }).passed, true);
    });
});

describe('wishlist body', () => {
    test('needs a valid product id', () => {
        assert.equal(run(wishlistBody, {}).passed, false);
        assert.equal(run(wishlistBody, { productId: 'not-an-id' }).passed, false);
        assert.equal(run(wishlistBody, { productId: '64b7f0c2a1b2c3d4e5f60718' }).passed, true);
    });
});
