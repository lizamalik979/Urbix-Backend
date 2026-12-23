import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { historyForModel, readSessionToken, sessionAccess, signSessionToken } from '../src/services/assistant/session.js';
import { sseFrame } from '../src/services/assistant/events.js';

const SID = '64b7f0c2a1b2c3d4e5f60718';

before(() => {
    process.env.JWT_TOKEN_SECRET = 'test-secret';
});

describe('session tokens', () => {
    test('round trip', () => {
        assert.equal(readSessionToken(signSessionToken(SID)), SID);
    });

    test('rejects tampered, foreign and malformed tokens', () => {
        assert.equal(readSessionToken(signSessionToken(SID) + 'x'), null);
        // A login token signed with the plain JWT secret is not a session token
        assert.equal(readSessionToken(jwt.sign({ sid: SID }, 'test-secret')), null);
        assert.equal(readSessionToken(jwt.sign({ sid: 'not-an-id' }, `assistant-session:test-secret`)), null);
        assert.equal(readSessionToken(undefined), null);
        assert.equal(readSessionToken('a'.repeat(2000)), null);
    });
});

describe('session access', () => {
    test('guest sessions: open to the token holder, claimed by the first signed-in user', () => {
        assert.equal(sessionAccess(null, null), 'ok');
        assert.equal(sessionAccess(null, 'u1'), 'claim');
    });

    test('claimed sessions: only their owner, signed in', () => {
        assert.equal(sessionAccess('u1', 'u1'), 'ok');
        assert.equal(sessionAccess('u1', null), 'login_required');
        assert.equal(sessionAccess('u1', 'u2'), 'forbidden');
    });
});

describe('history for the model', () => {
    test('starts with a shopper message and keeps the last N', () => {
        const messages = [
            { role: 'assistant' as const, text: 'orphan reply' },
            { role: 'user' as const, text: 'one' },
            { role: 'assistant' as const, text: 'two' },
            { role: 'user' as const, text: 'three' },
            { role: 'assistant' as const, text: 'four' }
        ];
        assert.deepEqual(historyForModel(messages, 2).map((c) => c.parts?.[0]?.text), ['three', 'four']);
        // A window that starts on a reply drops it, so the history opens with the shopper
        assert.deepEqual(historyForModel(messages, 3).map((c) => c.parts?.[0]?.text), ['three', 'four']);
        // The orphan reply before the first shopper message is dropped too
        assert.deepEqual(historyForModel(messages, 10).map((c) => c.parts?.[0]?.text), ['one', 'two', 'three', 'four']);
    });

    test('what a reply showed goes in an app note on the next shopper turn, not in the reply', () => {
        const history = historyForModel([
            { role: 'user', text: 'oats?' },
            { role: 'assistant', text: 'Here you go', products: [{ productId: SID, option: '1 kg', name: 'Rolled Oats' }], cartSuggestions: [{ productId: SID, option: '1 kg', quantity: 2, name: 'Rolled Oats' }] },
            { role: 'user', text: 'is it gluten free?' }
        ], 10);
        assert.deepEqual(history.map((c) => c.role), ['user', 'model', 'user']);
        assert.deepEqual(history[1].parts, [{ text: 'Here you go' }]);
        const [note, message] = history[2].parts?.map((p) => p.text ?? '') ?? [];
        assert.match(note, /^\[App note/);
        assert.match(note, new RegExp(`Rolled Oats \\(id ${SID}, option "1 kg"\\)`));
        assert.match(note, /add-to-cart buttons offered: Rolled Oats "1 kg" x2/);
        assert.equal(message, 'is it gluten free?');
    });

    test('a note on the last reply ends the history as a shopper turn', () => {
        const history = historyForModel([
            { role: 'user', text: 'oil?' },
            { role: 'assistant', text: '', products: [{ productId: SID, option: '1 ltr', name: 'Mustard Oil' }] }
        ], 10);
        assert.deepEqual(history.map((c) => c.role), ['user', 'model', 'user']);
        assert.match(history[2].parts?.[0]?.text ?? '', /Mustard Oil/);
    });

    test('notes an older reply copied are removed from what the model sees', () => {
        const history = historyForModel([
            { role: 'user', text: 'oil?' },
            { role: 'assistant', text: 'Try the mustard oil.\n[Product cards shown: Mustard Oil (id 6b1a45b5f9581ec80a618c23, option "1 ltr")]\n[Add-to-cart buttons offered: Mustard Oil "1 ltr" x1]' }
        ], 10);
        assert.deepEqual(history[1].parts, [{ text: 'Try the mustard oil.' }]);
    });

    test('skips empty replies and merges the shopper messages around them into one turn', () => {
        const history = historyForModel([{ role: 'user', text: 'hi' }, { role: 'assistant', text: '' }, { role: 'user', text: 'hello?' }], 10);
        assert.deepEqual(history.map((c) => c.role), ['user']);
        assert.deepEqual(history[0].parts?.map((p) => p.text), ['hi', 'hello?']);
    });
});

describe('server-sent events', () => {
    test('one event per frame, JSON on a single line', () => {
        assert.equal(sseFrame({ type: 'text', delta: 'Hi\nthere' }), 'event: text\ndata: {"delta":"Hi\\nthere"}\n\n');
        assert.equal(sseFrame({ type: 'done', messageId: null }), 'event: done\ndata: {"messageId":null}\n\n');
    });
});
