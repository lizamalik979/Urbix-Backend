import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AppNoteFilter, stripAppNotes } from '../src/services/assistant/appNotes.js';

const LEAK = 'Mustard oil is great for pickles.\n[Product cards shown: Mustard Oil (id 6b1a45b5f9581ec80a618c23, option "1 ltr")]\n[Add-to-cart buttons offered: Mustard Oil "1 ltr" x1]';

/** Streams text through a filter in pieces of `size` characters. */
const stream = (text: string, size: number) => {
    const filter = new AppNoteFilter();
    let out = '';
    for (let i = 0; i < text.length; i += size) out += filter.push(text.slice(i, i + size));
    return out + filter.flush();
};

describe('app notes', () => {
    test('stripped from saved text, with the blank lines they leave', () => {
        assert.equal(stripAppNotes(LEAK), 'Mustard oil is great for pickles.');
        assert.equal(stripAppNotes('Sure! [App note: cards shown] Tap Add.'), 'Sure! Tap Add.');
    });

    test('filtered out of a stream however it is split', () => {
        for (const size of [1, 3, 7, 40, 1000]) {
            assert.equal(stripAppNotes(stream(LEAK, size)), 'Mustard oil is great for pickles.', `pieces of ${size}`);
        }
    });

    test('other brackets pass through, closed or not', () => {
        for (const size of [1, 5, 1000]) {
            assert.equal(stream('Pack sizes [500 g or 1 kg] are in stock.', size), 'Pack sizes [500 g or 1 kg] are in stock.');
            assert.equal(stream('Choose one [optional', size), 'Choose one [optional');
            assert.equal(stream('a [b\nc] d', size), 'a [b\nc] d');
        }
    });
});
