import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    deriveDietTags,
    detectAllergens,
    embeddingHash,
    embeddingText,
    fuseRankings,
    matchesConstraints,
    optionFacts,
    summarizeProduct,
    unitPriceLabel,
    type CatalogProduct
} from '../src/utils/assistantCatalog.js';
import { liveFilter } from '../src/services/assistant/search.js';

const ID = '64b7f0c2a1b2c3d4e5f60718';

const food = (name: string, ingredients: string[], extra: Partial<CatalogProduct> = {}): CatalogProduct => ({
    _id: ID,
    name,
    price: 100,
    stock: 20,
    specifications: { ingredients },
    ...extra
});

describe('allergen detection', () => {
    test('finds allergens in ingredients and name', () => {
        assert.deepEqual(detectAllergens(food('Groundnut Oil', ['Cold pressed groundnut oil'])), ['peanut']);
        assert.deepEqual(detectAllergens(food('Hazelnut Cocoa Spread', ['Sugar', 'Palm oil', 'Hazelnuts (13%)', 'Cocoa (7%)', 'Milk solids'])), ['tree-nut', 'dairy']);
        assert.deepEqual(detectAllergens(food('Gingelly Oil', ['Sesame oil'])), ['sesame']);
        assert.deepEqual(detectAllergens(food('Whole Wheat Atta', ['Whole wheat'])), ['gluten']);
    });

    test('peanut butter and coconut milk are not dairy', () => {
        assert.deepEqual(detectAllergens(food('Peanut Butter', ['Roasted peanuts (90%)', 'Sugar', 'Salt'])), ['peanut']);
        assert.deepEqual(detectAllergens(food('Thai Curry Base', ['Coconut milk', 'Lemongrass'])), []);
    });

    test('eggless mayonnaise is not flagged as egg, but its milk solids are dairy', () => {
        const allergens = detectAllergens(food('Eggless Mayonnaise', ['Soybean oil', 'Water', 'Milk solids', 'Vinegar']));
        assert.ok(!allergens.includes('egg'));
        assert.ok(allergens.includes('dairy'));
        assert.ok(allergens.includes('soy'));
    });

    test('option labels count, so a Fruit & Nut variant flags the whole product', () => {
        const muesli = food('Muesli', ['Rolled oats'], { variants: [{ label: '500 g / Fruit & Nut', status: 'active', price: 299, stock: 5 }] });
        assert.ok(detectAllergens(muesli).includes('tree-nut'));
    });
});

describe('diet tags', () => {
    test('vegetarian and vegan only when ingredients are listed', () => {
        assert.deepEqual(deriveDietTags(food('Mystery Snack', [])), []);
        assert.ok(deriveDietTags(food('Masoor Dal', ['Split red lentils'])).includes('vegan'));
    });

    test('honey and dairy rule out vegan, eggs and meat rule out vegetarian', () => {
        const honey = deriveDietTags(food('Granola', ['Rolled oats', 'Honey']));
        assert.ok(honey.includes('vegetarian') && !honey.includes('vegan'));
        assert.ok(!deriveDietTags(food('Brown Eggs', ['Eggs'])).includes('vegetarian'));
        assert.ok(!deriveDietTags(food('Chicken Pickle', ['Chicken', 'Mustard oil'])).includes('vegetarian'));
        // Peanut butter is vegan: "butter" here isn't dairy
        assert.ok(deriveDietTags(food('Peanut Butter', ['Roasted peanuts', 'Salt'])).includes('vegan'));
    });

    test('nutrition tags come from the default variant, per 100 g', () => {
        const dal = food('Moong Dal', ['Split yellow moong'], {
            variants: [
                { label: '500 g', status: 'active', price: 82, stock: 9, nutrition: { protein: 2, sugar: 30 } },
                { label: '1 kg', status: 'active', isDefault: true, price: 160, stock: 9, nutrition: { protein: 24, sugar: 2, fat: 1.2, sodium: 15 } }
            ]
        });
        const tags = deriveDietTags(dal);
        for (const t of ['high-protein', 'low-sugar', 'low-fat', 'low-sodium'] as const) assert.ok(tags.includes(t), t);
        assert.ok(!tags.includes('sugar-free'));
    });

    test('gluten-free only when the product claims it', () => {
        assert.ok(deriveDietTags(food('White Quinoa', ['White quinoa'], { specifications: { ingredients: ['White quinoa'], benefits: ['Gluten free'] } })).includes('gluten-free-claim'));
        assert.ok(!deriveDietTags(food('Brown Rice', ['Brown rice'])).includes('gluten-free-claim'));
    });
});

describe('prices and options', () => {
    test('price per 100 g / ml / piece', () => {
        assert.equal(unitPriceLabel(140, 1, 'kg'), '₹14 per 100 g');
        assert.equal(unitPriceLabel(45, 500, 'g'), '₹9 per 100 g');
        assert.equal(unitPriceLabel(120, 1, 'l'), '₹12 per 100 ml');
        assert.equal(unitPriceLabel(60, 6, 'pcs'), '₹10 per piece');
        assert.equal(unitPriceLabel(60, null, 'g'), null);
    });

    test('variants: live price, MRP, stock state; drafts are left out', () => {
        const product = food('Basmati Rice', ['Aged basmati rice'], {
            stock: 100,
            attributes: [{ name: 'Weight', values: ['1 kg', '5 kg', '10 kg'] }],
            variants: [
                { label: '1 kg', status: 'active', price: 140, mrp: 160, stock: 50, netWeight: 1, netWeightUnit: 'kg' },
                { label: '5 kg', status: 'active', price: 650, stock: 3, netWeight: 5, netWeightUnit: 'kg' },
                { label: '10 kg', status: 'draft', price: 1200, stock: 10 }
            ]
        });
        const options = optionFacts(product);
        assert.deepEqual(options.map((o) => o.option), ['1 kg', '5 kg']);
        assert.equal(options[0].price, 140);
        assert.equal(options[0].mrp, 160);
        assert.equal(options[0].stock, 'in_stock');
        assert.equal(options[0].pricePerUnit, '₹14 per 100 g');
        assert.equal(options[1].stock, 'low_stock');
        assert.equal(options[1].unitsLeft, 3);
        assert.equal(summarizeProduct(product).priceFrom, 140);
    });

    test('a product without options is sold as Standard with its discount applied', () => {
        const [only] = optionFacts(food('Iodised Salt', ['Salt'], { price: 30, discount: 10 }));
        assert.equal(only.option, 'Standard');
        assert.equal(only.price, 27);
        assert.equal(only.mrp, 30);
    });

    test('out-of-stock variants make the product out of stock', () => {
        const s = summarizeProduct(food('Jam', ['Sugar'], { variants: [{ label: '200 g', status: 'active', price: 99, stock: 0 }] }));
        assert.equal(s.inStock, false);
    });
});

describe('constraints', () => {
    const base = { ingredientsListed: true, allergensDetected: [] as never[], dietTags: ['vegetarian' as const] };

    test('avoiding an allergen drops products without an ingredient list', () => {
        assert.equal(matchesConstraints({ ...base, ingredientsListed: false }, { excludeAllergens: ['peanut'] }), false);
        assert.equal(matchesConstraints(base, { excludeAllergens: ['peanut'] }), true);
        assert.equal(matchesConstraints({ ...base, allergensDetected: ['peanut'] as never[] }, { excludeAllergens: ['peanut'] }), false);
    });

    test('every diet tag must match', () => {
        assert.equal(matchesConstraints(base, { dietTags: ['vegetarian'] }), true);
        assert.equal(matchesConstraints(base, { dietTags: ['vegetarian', 'vegan'] }), false);
    });

    test('live filter: exact category (any case), price range, in stock by default', () => {
        const filter = liveFilter({ category: 'drinks', maxPrice: 200, minPrice: 0 });
        assert.deepEqual(filter.category, { $regex: '^drinks$', $options: 'i' });
        assert.deepEqual(filter.price, { $lte: 200 });
        assert.deepEqual(filter.stock, { $gt: 0 });
        assert.equal(liveFilter({ includeOutOfStock: true }).stock, undefined);
        // Regex characters in a category name can't widen the match
        assert.deepEqual(liveFilter({ category: 'Fats (.*)' }).category, { $regex: '^Fats \\(\\.\\*\\)$', $options: 'i' });
    });
});

describe('search helpers', () => {
    test('reciprocal rank fusion favours ids both lists rank high', () => {
        assert.deepEqual(fuseRankings([['a', 'b', 'c'], ['b', 'd']]).slice(0, 2), ['b', 'a']);
        assert.deepEqual(fuseRankings([[], ['x']]), ['x']);
    });

    test('embedding text leaves out price and stock; the hash follows text, model and size', () => {
        const p = food('Rolled Oats', ['Whole grain rolled oats'], { price: 99, stock: 7, category: 'Breakfast & Spreads' });
        const text = embeddingText(p);
        assert.match(text, /Rolled Oats/);
        assert.match(text, /Breakfast & Spreads/);
        assert.doesNotMatch(text, /99|stock/i);
        assert.equal(embeddingText({ ...p, price: 50, stock: 0 }), text);
        assert.notEqual(embeddingHash(text, 'm1', 768), embeddingHash(text, 'm2', 768));
        assert.notEqual(embeddingHash(text, 'm1', 768), embeddingHash(text, 'm1', 1536));
    });
});
