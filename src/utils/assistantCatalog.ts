import crypto from 'crypto';
import {
    getAvailableStock,
    getEffectiveAttributes,
    getUnitPrice,
    getVariantListPrice,
    hasVariants,
    isPurchasableVariant,
    type StockProduct
} from './variantPricing.js';

/**
 * What the shopping assistant knows about a product, derived from the catalogue on every request (never cached
 * in the embedding collection, so it can't go stale): allergens and diet tags found in the listed ingredients,
 * nutrition tags, and a compact summary for the model.
 *
 * Allergen detection is deliberately over-inclusive: a word that might mean an allergen counts. Diet tags that
 * depend on something being ABSENT (vegetarian, vegan) are only given when ingredients are listed, and the
 * assistant must say they are "based on the listed ingredients" (services/assistant/prompt.ts).
 */

export const ALLERGENS = ['peanut', 'tree-nut', 'gluten', 'dairy', 'egg', 'soy', 'sesame', 'fish', 'shellfish', 'mustard'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const DIET_TAGS = [
    'vegetarian', 'vegan', 'gluten-free-claim',
    'high-protein', 'low-sugar', 'sugar-free', 'low-fat', 'low-sodium'
] as const;
export type DietTag = (typeof DIET_TAGS)[number];

// Phrases that contain an allergen word but aren't that allergen; removed before matching
const NOT_DAIRY = /\b(peanut|nut|almond|cashew|cocoa|shea|apple)\s+butter\b|\b(coconut|almond|soy|soya|oat|rice|cashew)\s+milk\b|\bmilk\s+thistle\b/gi;

const ALLERGEN_PATTERNS: Readonly<Record<Allergen, RegExp>> = {
    peanut: /\b(pea\s?nuts?|ground\s?nuts?|monkey\s?nuts?|arachis|moongphali)\b/i,
    'tree-nut': /\b(almonds?|cashews?|walnuts?|hazelnuts?|pistachios?|pecans?|macadamias?|brazil\s?nuts?|pine\s?nuts?|badam|kaju|akhrot|pista|chironji|nuts?)\b/i,
    gluten: /\b(wheat|atta|maida|semolina|sooji|suji|rava|barley|rye|malt|spelt|oats?|seitan|durum|vermicelli|bulgur|couscous|bread\s?crumbs?)\b/i,
    dairy: /\b(milk|butter|ghee|cheese|paneer|cream|curd|yog(h)?urt|whey|casein(ate)?|lactose|khoya|khoa|mawa|dahi|buttermilk|chhena)\b/i,
    egg: /\b(eggs?|albumen|egg\s?white|egg\s?yolk)\b/i,
    soy: /\b(soy|soya|soybeans?|soyabeans?|tofu|edamame)\b/i,
    sesame: /\b(sesame|til|tahini|gingelly)\b/i,
    fish: /\b(fish|anchov(y|ies)|tuna|salmon|sardines?|mackerel|cod|hilsa|basa)\b/i,
    shellfish: /\b(prawns?|shrimps?|crabs?|lobsters?|shellfish|oysters?|mussels?|squid)\b/i,
    mustard: /\b(mustard|rai|sarson)\b/i
};

const NON_VEG = /\b(chicken|mutton|lamb|goat|beef|pork|bacon|ham|meat|gelatine?|lard|eggs?|egg\s?white|albumen|fish|anchov(y|ies)|tuna|salmon|sardines?|prawns?|shrimps?|crabs?|squid|keema)\b/i;
const NON_VEGAN = /\b(honey|milk|butter|ghee|cheese|paneer|cream|curd|yog(h)?urt|whey|casein(ate)?|lactose|khoya|khoa|mawa|dahi)\b/i;
const GLUTEN_FREE_CLAIM = /\bgluten[\s-]?free\b/i;

/** The product fields the assistant reads. Lean documents and hydrated ones both fit. */
export interface CatalogProduct extends StockProduct {
    _id: unknown;
    name: string;
    description?: string | null;
    category?: string | null;
    subCategory?: string | null;
    bestseller?: boolean | null;
    ratingAverage?: number | null;
    ratingCount?: number | null;
    image?: unknown[] | null;
    specifications?: {
        weight?: number | null;
        weightUnit?: string | null;
        servings?: string | null;
        shelfLife?: string | null;
        ingredients?: string[] | null;
        benefits?: string[] | null;
    } | null;
    variants?: CatalogVariant[] | null;
}

export interface CatalogVariant {
    label: string;
    options?: { name: string; value: string }[] | null;
    status?: string | null;
    isDefault?: boolean | null;
    price?: number | null;
    mrp?: number | null;
    stock?: number | null;
    trackInventory?: boolean | null;
    allowBackorder?: boolean | null;
    lowStockThreshold?: number | null;
    netWeight?: number | null;
    netWeightUnit?: string | null;
    packSize?: number | null;
    shortDescription?: string | null;
    highlights?: string[] | null;
    nutrition?: Partial<Record<NutritionField, number | null>> | null;
}

type NutritionField = 'energyKcal' | 'protein' | 'carbohydrates' | 'sugar' | 'fat' | 'saturatedFat' | 'sodium';

const clean = (s: unknown): string => (typeof s === 'string' ? s.trim() : '');
const list = <T>(arr: T[] | null | undefined): T[] => (Array.isArray(arr) ? arr : []);

export const ingredientsOf = (p: CatalogProduct): string[] => list(p.specifications?.ingredients).map(clean).filter(Boolean);

/** Allergens any of the product's words might mean: ingredients, name and option labels (over-inclusive). */
export function detectAllergens(p: CatalogProduct): Allergen[] {
    const text = [p.name, ...ingredientsOf(p), ...list(p.variants).map((v) => v.label)].join(' \n ');
    const dairyText = text.replace(NOT_DAIRY, ' ');
    return ALLERGENS.filter((a) => ALLERGEN_PATTERNS[a].test(a === 'dairy' ? dairyText : text));
}

/** The variant the nutrition and price facts are read from: the default active one, else the first active one. */
export function primaryVariant(p: CatalogProduct): CatalogVariant | undefined {
    const active = list(p.variants).filter(isPurchasableVariant);
    return active.find((v) => v.isDefault) ?? active[0];
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Diet tags. Vegetarian / vegan only when ingredients are listed and none of them rules it out.
 * Nutrition tags use per-100 g thresholds in line with FSSAI claim rules (low sugar ≤ 5 g, sugar free ≤ 0.5 g,
 * low fat ≤ 3 g, low sodium ≤ 120 mg); high protein is ≥ 10 g per 100 g or a "protein" benefit.
 */
export function deriveDietTags(p: CatalogProduct): DietTag[] {
    const tags = new Set<DietTag>();
    const ingredients = ingredientsOf(p);
    if (ingredients.length > 0) {
        const text = ingredients.join(' \n ');
        if (!NON_VEG.test(text)) {
            tags.add('vegetarian');
            if (!NON_VEGAN.test(text.replace(NOT_DAIRY, ' '))) tags.add('vegan');
        }
    }
    const claims = [p.description, ...list(p.specifications?.benefits), ...list(primaryVariant(p)?.highlights)].join(' \n ');
    if (GLUTEN_FREE_CLAIM.test(claims)) tags.add('gluten-free-claim');
    if (/\bhigh\s+(in\s+)?protein\b|\bprotein[\s-]rich\b/i.test(claims)) tags.add('high-protein');

    const n = primaryVariant(p)?.nutrition ?? {};
    const protein = num(n.protein), sugar = num(n.sugar), fat = num(n.fat), sodium = num(n.sodium);
    if (protein !== null && protein >= 10) tags.add('high-protein');
    if (sugar !== null && sugar <= 5) tags.add('low-sugar');
    if (sugar !== null && sugar <= 0.5) tags.add('sugar-free');
    if (fat !== null && fat <= 3) tags.add('low-fat');
    if (sodium !== null && sodium <= 120) tags.add('low-sodium');
    return DIET_TAGS.filter((t) => tags.has(t));
}

// ---- prices and options ----

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Price per 100 g / 100 ml (or per piece) for a pack, or null when the pack size is unknown. */
export function unitPriceLabel(price: number, netWeight: number | null | undefined, unit: string | null | undefined): string | null {
    const w = num(netWeight);
    if (!w || w <= 0 || !(price >= 0)) return null;
    switch (unit) {
        case 'g': return `₹${round2((price / w) * 100)} per 100 g`;
        case 'kg': return `₹${round2((price / (w * 1000)) * 100)} per 100 g`;
        case 'ml': return `₹${round2((price / w) * 100)} per 100 ml`;
        case 'l': return `₹${round2((price / (w * 1000)) * 100)} per 100 ml`;
        case 'pcs': return `₹${round2(price / w)} per piece`;
        default: return null;
    }
}

export type StockState = 'in_stock' | 'low_stock' | 'out_of_stock';

export interface OptionFacts {
    /** The cart's option label ("500 g / Masala"); "Standard" for products without options */
    option: string;
    price: number;
    /** Price before discount, when there is one */
    mrp: number | null;
    stock: StockState;
    /** Only when stock is low: how many are left */
    unitsLeft?: number;
    packSize: string | null;
    pricePerUnit: string | null;
}

const variantStockState = (p: CatalogProduct, v: CatalogVariant): { state: StockState; left?: number } => {
    if (v.trackInventory === false || v.allowBackorder) return { state: 'in_stock' };
    const left = getAvailableStock(p, v.label);
    if (left <= 0) return { state: 'out_of_stock' };
    const threshold = num(v.lowStockThreshold) ?? 5;
    return left <= threshold ? { state: 'low_stock', left } : { state: 'in_stock' };
};

/**
 * Every option a shopper can buy, with live price and stock. Products with explicit variants list their active
 * variants; legacy products list each value of their single option, or "Standard" when they have none.
 * Products with several legacy attributes and no variants list only the first combination's price as "from".
 */
export function optionFacts(p: CatalogProduct, max = 12): OptionFacts[] {
    if (hasVariants(p)) {
        return list(p.variants).filter(isPurchasableVariant).slice(0, max).map((v) => {
            const price = getUnitPrice(p, v.label);
            const listPrice = getVariantListPrice(p, v.label);
            const { state, left } = variantStockState(p, v);
            const pack = num(v.netWeight) ? `${v.netWeight} ${v.netWeightUnit || 'g'}` : null;
            return {
                option: v.label,
                price,
                mrp: listPrice > price ? listPrice : null,
                stock: state,
                ...(left !== undefined && { unitsLeft: left }),
                packSize: pack,
                pricePerUnit: unitPriceLabel(price, v.netWeight, v.netWeightUnit)
            };
        });
    }
    const attributes = getEffectiveAttributes(p);
    const labels = attributes.length === 0
        ? ['Standard']
        : attributes.length === 1
            ? Array.from(attributes[0].values ?? []).slice(0, max)
            : [attributes.map((a) => Array.from(a.values ?? [])[0]).join(' / ')];
    const spec = p.specifications;
    return labels.map((label) => {
        const price = getUnitPrice(p, label);
        const listPrice = getVariantListPrice(p, label);
        const left = getAvailableStock(p, label);
        return {
            option: label,
            price,
            mrp: listPrice > price ? listPrice : null,
            stock: left <= 0 ? 'out_of_stock' : left <= 5 ? 'low_stock' : 'in_stock',
            ...(left > 0 && left <= 5 && { unitsLeft: left }),
            packSize: num(spec?.weight) ? `${spec?.weight} ${spec?.weightUnit || 'g'}` : null,
            pricePerUnit: unitPriceLabel(price, spec?.weight, spec?.weightUnit)
        };
    });
}

export interface ProductSummary {
    id: string;
    name: string;
    category: string;
    subCategory?: string;
    bestseller?: true;
    rating: { average: number; reviews: number };
    priceFrom: number | null;
    inStock: boolean;
    options: OptionFacts[];
    ingredientsListed: boolean;
    allergensDetected: Allergen[];
    dietTags: DietTag[];
}

/** The compact view search results give the model. */
export function summarizeProduct(p: CatalogProduct): ProductSummary {
    const options = optionFacts(p, 8);
    const buyable = options.filter((o) => o.stock !== 'out_of_stock');
    const prices = (buyable.length ? buyable : options).map((o) => o.price);
    return {
        id: String(p._id),
        name: p.name,
        category: clean(p.category),
        ...(clean(p.subCategory) && { subCategory: clean(p.subCategory) }),
        ...(p.bestseller && { bestseller: true as const }),
        rating: { average: round2(Number(p.ratingAverage) || 0), reviews: Number(p.ratingCount) || 0 },
        priceFrom: prices.length ? Math.min(...prices) : null,
        inStock: buyable.length > 0,
        options,
        ingredientsListed: ingredientsOf(p).length > 0,
        allergensDetected: detectAllergens(p),
        dietTags: deriveDietTags(p)
    };
}

const truncate = (s: unknown, max: number): string => {
    const text = clean(s);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** Everything the product page shows, for get_product_details / compare_products. */
export function productDetails(p: CatalogProduct) {
    const primary = primaryVariant(p);
    const nutrition = primary?.nutrition ?? {};
    const nutritionPer100: Record<string, number> = {};
    for (const [key, value] of Object.entries(nutrition)) {
        if (num(value) !== null) nutritionPer100[key === 'sodium' ? 'sodiumMg' : key === 'energyKcal' ? 'energyKcal' : `${key}G`] = value as number;
    }
    const spec = p.specifications ?? {};
    return {
        ...summarizeProduct(p),
        description: truncate(p.description, 1500),
        highlights: list(primary?.highlights).slice(0, 8),
        servings: clean(spec.servings) || null,
        shelfLife: clean(spec.shelfLife) || null,
        ingredients: ingredientsOf(p),
        benefits: list(spec.benefits).map(clean).filter(Boolean),
        nutritionPer100: Object.keys(nutritionPer100).length ? nutritionPer100 : null
    };
}

// ---- embeddings ----

/** The text a product's embedding is made from. Prices and stock are left out: they change, the meaning doesn't. */
export function embeddingText(p: CatalogProduct): string {
    const tags = [...deriveDietTags(p), ...detectAllergens(p).map((a) => `contains ${a}`)];
    const lines = [
        p.name,
        [clean(p.category), clean(p.subCategory)].filter(Boolean).join(' > '),
        truncate(p.description, 800),
        list(p.variants).length ? `Options: ${list(p.variants).filter(isPurchasableVariant).map((v) => v.label).join(', ')}` : '',
        ingredientsOf(p).length ? `Ingredients: ${ingredientsOf(p).join(', ')}` : '',
        list(p.specifications?.benefits).length ? `Benefits: ${list(p.specifications?.benefits).join(', ')}` : '',
        clean(p.specifications?.servings) ? `Serves: ${clean(p.specifications?.servings)}` : '',
        tags.length ? `Tags: ${tags.join(', ')}` : ''
    ];
    return lines.filter(Boolean).join('\n').slice(0, 2000);
}

/** Changes whenever the embedding would: the text, the model or the vector size. */
export const embeddingHash = (text: string, model: string, dimensions: number): string =>
    crypto.createHash('sha256').update(`${model}|${dimensions}|${text}`).digest('hex');

/** Reciprocal rank fusion: merge ranked id lists (text search, vector search) into one ranking. */
export function fuseRankings(rankings: string[][], k = 60): string[] {
    const scores = new Map<string, number>();
    for (const ranking of rankings) {
        ranking.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)));
    }
    return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

/** Keep products that match the shopper's allergen and diet constraints. */
export function matchesConstraints(
    s: Pick<ProductSummary, 'ingredientsListed' | 'allergensDetected' | 'dietTags'>,
    { excludeAllergens = [], dietTags = [] }: { excludeAllergens?: Allergen[]; dietTags?: DietTag[] }
): boolean {
    // Avoiding an allergen: only products whose ingredients are listed and don't mention it
    if (excludeAllergens.length > 0) {
        if (!s.ingredientsListed) return false;
        if (excludeAllergens.some((a) => s.allergensDetected.includes(a))) return false;
    }
    return dietTags.every((t) => s.dietTags.includes(t));
}
