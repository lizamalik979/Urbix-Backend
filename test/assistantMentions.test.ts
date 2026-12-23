import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { nameWords, productsMentioned } from '../src/services/assistant/mentions.js';

const p = (productId: string, name: string) => ({ productId, name });
const ids = (list: { productId: string }[]) => list.map((x) => x.productId);

describe('products a reply names', () => {
    test('name words drop units, numbers, punctuation and plural s', () => {
        assert.deepEqual(nameWords('Spicy Masala Chips 100 gms'), ['spicy', 'masala', 'chip']);
        assert.deepEqual(nameWords('Fruit & Nut'), ['fruit', 'nut']);
    });

    test('a paraphrased name matches; names the reply does not mention do not', () => {
        const candidates = [p('a', 'Kettle Cooked Potato Chips'), p('b', 'Sour Cream Chips'), p('c', 'Rolled Oats')];
        const text = 'The kettle-cooked peri peri potato chips are a great pick. If you prefer creamier, try the sour cream ones.';
        assert.deepEqual(ids(productsMentioned(text, candidates)), ['a', 'b']);
    });

    test('a brand-prefixed name matches when most of its words are used', () => {
        assert.deepEqual(ids(productsMentioned('a chilled classic cold coffee goes well', [p('c', 'Ganga Pantry Classic Cold Coffee')])), ['c']);
    });

    test('in order of first mention, without repeats', () => {
        const candidates = [p('a', 'Basmati Rice'), p('b', 'Biryani Masala'), p('a', 'Basmati Rice')];
        assert.deepEqual(ids(productsMentioned('Start with the biryani masala, then the basmati rice.', candidates)), ['b', 'a']);
    });

    test('one shared word is not enough for a longer name', () => {
        assert.deepEqual(productsMentioned('These chips are crunchy', [p('a', 'Sour Cream Chips')]), []);
    });

    test('a one-word name must appear as a word', () => {
        assert.deepEqual(ids(productsMentioned('Add some ghee on top', [p('a', 'Ghee'), p('b', 'Honey')])), ['a']);
        assert.deepEqual(productsMentioned('ghees', [p('b', 'Honey')]), []);
    });

    test('a weaker match whose words are inside a better match is dropped', () => {
        const candidates = [p('a', 'Peri Peri Spicy Masala'), p('b', 'Spicy Masala Chips')];
        assert.deepEqual(ids(productsMentioned('The spicy masala chips are bold.', candidates)), ['b']);
        assert.deepEqual(ids(productsMentioned('Peri peri spicy masala, or the spicy masala chips.', candidates)), ['a', 'b']);
    });
});
