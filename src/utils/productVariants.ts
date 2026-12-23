import { VARIANT_SEPARATOR, type ProductAttribute } from './variantPricing.js';

/**
 * Validation and normalisation of product variants sent by the admin (and re-checked when a product
 * changes). Pure: no database access, so it can be unit tested; the catalogue-wide SKU check lives in
 * the product controller.
 *
 * Issues carry the variant index and the admin form's field name, so the admin can show each one under
 * its field. Field names: optionValues[.<attribute>], title, sku, barcode, status, isDefault, imageIds,
 * mrp, sellingPrice, costPrice, gstRate, hsnCode, stock, lowStockThreshold, minOrderQty, maxOrderQty,
 * warehouse, netWeight, netWeightUnit, shippingWeight, length, width, height, packSize, shortDescription,
 * highlights, specs, nutrition.<key>.
 */

export const MAX_VARIANTS = 100;
export const VARIANT_STATUSES = ['active', 'draft', 'hidden'] as const;
export type VariantStatus = (typeof VARIANT_STATUSES)[number];
export const GST_RATES = [0, 5, 12, 18, 28] as const;
export const WEIGHT_UNITS = ['g', 'kg', 'ml', 'l', 'pcs'] as const;
export const NUTRITION_KEYS = ['energyKcal', 'protein', 'carbohydrates', 'sugar', 'fat', 'saturatedFat', 'sodium'] as const;
export type NutritionKey = (typeof NUTRITION_KEYS)[number];

const MAX_PRICE = 10_000_000;
const MAX_STOCK = 1_000_000;
const MAX_SPECS = 40;
const MAX_HIGHLIGHTS = 10;
const HSN_PATTERN = /^\d{4,8}$/;
const BARCODE_PATTERN = /^(\d{8}|\d{12,14})$/;

export interface VariantIssue {
    /** Index of the variant in the list sent; -1 for problems with the list as a whole. */
    index: number;
    field: string;
    message: string;
}

export interface CleanVariant {
    options: { name: string; value: string }[];
    label: string;
    title: string;
    sku: string;
    barcode: string;
    status: VariantStatus;
    isDefault: boolean;
    position: number;
    images: string[];
    /** The selling price (see src/db/schema/products.ts). Null only for incomplete drafts. */
    price: number | null;
    mrp: number | null;
    costPrice: number | null;
    discountPercent: number;
    gstRate: number | null;
    hsnCode: string;
    priceIncludesTax: boolean;
    stock: number;
    lowStockThreshold: number;
    trackInventory: boolean;
    allowBackorder: boolean;
    minOrderQty: number;
    maxOrderQty: number | null;
    warehouse: string;
    netWeight: number | null;
    netWeightUnit: string;
    shippingWeight: number | null;
    dimensions: { length: number | null; width: number | null; height: number | null };
    packSize: number | null;
    shortDescription: string;
    highlights: string[];
    specs: { key: string; value: string }[];
    nutrition: Record<NutritionKey, number | null>;
}

export interface ResolveVariantsOptions {
    /**
     * On (a save from the admin form): every issue is reported. Off (re-checking stored variants after the
     * product's attributes or images changed): variants whose options no longer fit are dropped, other
     * problems are left as stored, and a missing or doubled default is repaired.
     */
    strict?: boolean;
    /** The product's default price, used by variants sent without a selling price. */
    defaultPrice?: number | null;
}

export interface ResolveVariantsResult {
    variants: CleanVariant[];
    /** For each returned variant, its index in the list sent (issues use these indexes). */
    indexes: number[];
    issues: VariantIssue[];
}

const isBlank = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const roundMoney = (n: number): number => Math.round(n * 100) / 100;
const imageUrlOf = (img: unknown): string =>
    typeof img === 'object' && img !== null && 'src' in img ? String((img as { src: unknown }).src) : String(img);

/** MRP discount in whole percent: 0 without an MRP or when the selling price isn't below it. */
export const discountFromMrp = (mrp: number | null, price: number | null): number =>
    mrp !== null && price !== null && mrp > 0 && price < mrp ? Math.round(((mrp - price) / mrp) * 100) : 0;

/** Parse the variant list (a JSON array or a JSON string of one). Throws a plain Error on bad JSON. */
export const parseVariantList = (raw: unknown): unknown[] | undefined => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            throw new Error('Invalid JSON format for variants');
        }
    }
    if (!Array.isArray(parsed)) throw new Error('variants must be a list');
    return parsed;
};

/** Reads one variant's fields, recording issues instead of throwing. */
class FieldReader {
    constructor(
        private readonly entry: Record<string, unknown>,
        private readonly index: number,
        private readonly issues: VariantIssue[]
    ) {}

    issue(field: string, message: string): void {
        this.issues.push({ index: this.index, field, message });
    }

    text(key: string, max: number, field = key, value: unknown = this.entry[key]): string {
        if (isBlank(value)) return '';
        if (typeof value !== 'string' && typeof value !== 'number') {
            this.issue(field, 'Must be text');
            return '';
        }
        const out = String(value).trim();
        if (out.length > max) {
            this.issue(field, `At most ${max} characters`);
            return out.slice(0, max);
        }
        return out;
    }

    number(
        key: string,
        { min = 0, max = MAX_PRICE, integer = false, field = key, value = this.entry[key] }:
            { min?: number; max?: number; integer?: boolean; field?: string; value?: unknown } = {}
    ): number | null {
        if (isBlank(value)) return null;
        const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
        if (!Number.isFinite(num)) {
            this.issue(field, 'Must be a number');
            return null;
        }
        if (num < 0 && min >= 0) {
            this.issue(field, "Can't be negative");
            return null;
        }
        if (integer && !Number.isInteger(num)) {
            this.issue(field, 'Must be a whole number');
            return null;
        }
        if (num < min) {
            this.issue(field, `Must be at least ${min}`);
            return null;
        }
        if (num > max) {
            this.issue(field, `Must be at most ${max.toLocaleString('en-IN')}`);
            return null;
        }
        return num;
    }

    boolean(key: string, fallback: boolean): boolean {
        const value = this.entry[key];
        if (isBlank(value)) return fallback;
        return value === true || value === 'true';
    }

    /** `key` may be sent nested (`dimensions.length`) or flat (`length`). */
    nested(group: string, key: string): unknown {
        const parent = this.entry[group];
        if (parent && typeof parent === 'object' && key in (parent as object)) return (parent as Record<string, unknown>)[key];
        return this.entry[key];
    }
}

/** The option values a variant picks, from `options: [{ name, value }]` or `optionValues: { name: value }`. */
const readChosenOptions = (entry: Record<string, unknown>): Map<string, string> => {
    const chosen = new Map<string, string>();
    const set = (name: unknown, value: unknown) => {
        if (typeof name !== 'string' || (typeof value !== 'string' && typeof value !== 'number')) return;
        const v = String(value).trim();
        if (v) chosen.set(name.trim(), v);
    };
    if (Array.isArray(entry.options)) {
        for (const opt of entry.options as unknown[]) {
            if (opt && typeof opt === 'object') set((opt as Record<string, unknown>).name, (opt as Record<string, unknown>).value);
        }
    } else if (entry.options && typeof entry.options === 'object') {
        for (const [name, value] of Object.entries(entry.options as Record<string, unknown>)) set(name, value);
    }
    if (entry.optionValues && typeof entry.optionValues === 'object' && !Array.isArray(entry.optionValues)) {
        for (const [name, value] of Object.entries(entry.optionValues as Record<string, unknown>)) set(name, value);
    }
    return chosen;
};

/** Photos a variant can have, its own uploads included. */
export const MAX_VARIANT_IMAGES = 20;

/** An image uploaded for one variant only (not among the product's images): an http(s) URL. */
const isVariantImageUrl = (url: string): boolean => url.length <= 2048 && /^https?:\/\/[^\s"'<>]+$/i.test(url);

const readStrings = (raw: unknown): string[] =>
    (Array.isArray(raw) ? raw : [])
        .filter((s): s is string | number => typeof s === 'string' || typeof s === 'number')
        .map((s) => String(s).trim())
        .filter(Boolean);

/**
 * Validate and normalise the variants: [{ options | optionValues, title, sku, barcode, status, isDefault,
 * images, mrp, sellingPrice | price, costPrice, gstRate, hsnCode, priceIncludesTax, stock, …, specs, nutrition }].
 *
 * Every variant: known option values, no negative or malformed numbers, selling price ≤ MRP, min ≤ max order
 * quantity, SKUs unique within the product, no two variants with the same complete combination.
 * Active variants also need every option value, a selling price (own or the product default), stock when
 * inventory is tracked, and at least one image. The list needs exactly one default, and it must be active
 * when any variant is.
 *
 * Variants sent without a `status` come from clients that predate it: they are treated as active, the first
 * becomes the default when none is marked, and one without images gets the product cover (as it always did).
 */
export const resolveVariants = (
    parsed: unknown[] | undefined,
    attributes: ProductAttribute[],
    productImages: unknown[],
    { strict = true, defaultPrice = null }: ResolveVariantsOptions = {}
): ResolveVariantsResult => {
    const issues: VariantIssue[] = [];
    if (!parsed || parsed.length === 0) return { variants: [], indexes: [], issues };
    if (attributes.length === 0) {
        if (strict) issues.push({ index: -1, field: 'optionValues', message: 'Add at least one attribute before adding variants' });
        return { variants: [], indexes: [], issues };
    }
    if (parsed.length > MAX_VARIANTS) {
        issues.push({ index: -1, field: 'variants', message: `A product can have at most ${MAX_VARIANTS} variants` });
        return { variants: [], indexes: [], issues };
    }

    const images = productImages.map(imageUrlOf);
    const imageSet = new Set(images);
    const cover = images[0];
    const fallbackPrice = defaultPrice !== null && defaultPrice !== undefined && Number(defaultPrice) > 0 ? Number(defaultPrice) : null;

    const kept: CleanVariant[] = [];
    const keptIndex: number[] = [];
    const legacyDefaults = parsed.every((item) => !item || typeof item !== 'object' || !('isDefault' in item));

    parsed.forEach((item, index) => {
        const own: VariantIssue[] = [];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            own.push({ index, field: 'variants', message: `Variant ${index + 1} is invalid` });
            if (strict) issues.push(...own);
            return;
        }
        const entry = item as Record<string, unknown>;
        const read = new FieldReader(entry, index, own);
        const legacy = !('status' in entry);

        // ---- Identity ----
        const statusRaw = isBlank(entry.status) ? 'active' : String(entry.status);
        const status: VariantStatus = (VARIANT_STATUSES as readonly string[]).includes(statusRaw) ? statusRaw as VariantStatus : 'active';
        if (statusRaw !== status) read.issue('status', 'Status must be active, draft or hidden');
        const active = status === 'active';

        const chosen = readChosenOptions(entry);
        let structural = false;
        const options: { name: string; value: string }[] = [];
        for (const attr of attributes) {
            const value = chosen.get(attr.name);
            if (!value) {
                if (active) read.issue(`optionValues.${attr.name}`, `Choose a ${attr.name}`);
                continue;
            }
            if (!Array.from(attr.values ?? []).includes(value)) {
                read.issue(`optionValues.${attr.name}`, `"${value}" isn't one of the ${attr.name} options`);
                structural = true;
                continue;
            }
            options.push({ name: attr.name, value });
        }
        const label = options.map((o) => o.value).join(VARIANT_SEPARATOR);
        const title = read.text('title', 200) || label;
        const sku = read.text('sku', 60);
        const barcode = read.text('barcode', 14);
        if (barcode && !BARCODE_PATTERN.test(barcode)) read.issue('barcode', 'Use an 8, 12, 13 or 14 digit EAN/UPC');

        // ---- Media ----
        // A variant's photos: product images, or photos uploaded for this variant only (their own URLs)
        const imageList = Array.from(
            new Set(readStrings(entry.images ?? entry.imageIds).filter((img) => imageSet.has(img) || isVariantImageUrl(img)))
        ).slice(0, MAX_VARIANT_IMAGES);
        if (imageList.length === 0 && legacy && cover) imageList.push(cover);
        if (active && imageList.length === 0) read.issue('imageIds', 'Pick at least one image');

        // ---- Pricing & tax ----
        const sellingRaw = 'sellingPrice' in entry ? entry.sellingPrice : entry.price;
        let price = read.number('sellingPrice', { value: sellingRaw, max: MAX_PRICE });
        if (price === null && isBlank(sellingRaw)) price = fallbackPrice;
        if (price !== null) price = roundMoney(price);
        if (active && !(price !== null && price > 0)) read.issue('sellingPrice', 'Set a selling price, or a default price for the product');
        let mrp = read.number('mrp', { max: MAX_PRICE });
        if (mrp !== null) mrp = roundMoney(mrp);
        if (mrp !== null && mrp <= 0) mrp = null;
        if (mrp !== null && price !== null && price > mrp) read.issue('sellingPrice', "Selling price can't be more than the MRP");
        const costRaw = read.number('costPrice', { max: MAX_PRICE });
        const costPrice = costRaw === null ? null : roundMoney(costRaw);
        const gstRate = read.number('gstRate', { max: 28 });
        if (gstRate !== null && !(GST_RATES as readonly number[]).includes(gstRate)) read.issue('gstRate', 'GST must be 0, 5, 12, 18 or 28%');
        const hsnCode = read.text('hsnCode', 8);
        if (hsnCode && !HSN_PATTERN.test(hsnCode)) read.issue('hsnCode', 'HSN codes are 4 to 8 digits');

        // ---- Inventory ----
        const trackInventory = read.boolean('trackInventory', true);
        const stock = read.number('stock', { max: MAX_STOCK, integer: true });
        if (active && trackInventory && stock === null && isBlank(entry.stock)) read.issue('stock', 'Enter the stock (0 is fine)');
        const lowStockThreshold = read.number('lowStockThreshold', { max: MAX_STOCK, integer: true });
        const minOrderQty = read.number('minOrderQty', { min: 1, max: 10_000, integer: true });
        const maxOrderQty = read.number('maxOrderQty', { min: 1, max: 10_000, integer: true });
        if (minOrderQty !== null && maxOrderQty !== null && minOrderQty > maxOrderQty) {
            read.issue('maxOrderQty', "Max order quantity can't be below the minimum");
        }

        // ---- Shipping ----
        const unitRaw = isBlank(entry.netWeightUnit) ? 'g' : String(entry.netWeightUnit);
        const netWeightUnit = (WEIGHT_UNITS as readonly string[]).includes(unitRaw) ? unitRaw : 'g';
        if (unitRaw !== netWeightUnit) read.issue('netWeightUnit', 'Unknown unit');
        const dimension = (key: 'length' | 'width' | 'height') => read.number(key, { value: read.nested('dimensions', key), max: 10_000 });

        // ---- Content ----
        const highlights = readStrings(entry.highlights);
        if (highlights.length > MAX_HIGHLIGHTS) read.issue('highlights', `At most ${MAX_HIGHLIGHTS} highlights`);
        if (highlights.some((h) => h.length > 120)) read.issue('highlights', 'Each highlight can be at most 120 characters');

        // ---- Specs ----
        const specs: { key: string; value: string }[] = [];
        for (const row of Array.isArray(entry.specs) ? entry.specs as unknown[] : []) {
            if (!row || typeof row !== 'object') continue;
            const key = read.text('key', 60, 'specs', (row as Record<string, unknown>).key);
            const value = read.text('value', 500, 'specs', (row as Record<string, unknown>).value);
            if (!key && !value) continue;
            if (!key) {
                read.issue('specs', 'Every specification with a value needs a name');
                continue;
            }
            specs.push({ key, value });
        }
        if (specs.length > MAX_SPECS) read.issue('specs', `At most ${MAX_SPECS} specifications`);

        // ---- Nutrition ----
        const nutrition = {} as Record<NutritionKey, number | null>;
        for (const key of NUTRITION_KEYS) {
            nutrition[key] = read.number(key, { field: `nutrition.${key}`, value: read.nested('nutrition', key), max: 100_000 });
        }

        const variant: CleanVariant = {
            options,
            label,
            title,
            sku,
            barcode,
            status,
            isDefault: read.boolean('isDefault', false),
            position: 0,
            images: imageList,
            price,
            mrp,
            costPrice,
            discountPercent: discountFromMrp(mrp, price),
            gstRate,
            hsnCode,
            priceIncludesTax: read.boolean('priceIncludesTax', true),
            stock: stock ?? 0,
            lowStockThreshold: lowStockThreshold ?? 5,
            trackInventory,
            allowBackorder: read.boolean('allowBackorder', false),
            minOrderQty: minOrderQty ?? 1,
            maxOrderQty,
            warehouse: read.text('warehouse', 100),
            netWeight: read.number('netWeight', { max: 1_000_000 }),
            netWeightUnit,
            shippingWeight: read.number('shippingWeight', { max: 1_000_000 }),
            dimensions: { length: dimension('length'), width: dimension('width'), height: dimension('height') },
            packSize: read.number('packSize', { min: 1, max: 10_000, integer: true }),
            shortDescription: read.text('shortDescription', 500),
            highlights: highlights.slice(0, MAX_HIGHLIGHTS).map((h) => h.slice(0, 120)),
            specs: specs.slice(0, MAX_SPECS),
            nutrition
        };

        if (strict) {
            issues.push(...own);
        } else if (structural) {
            return; // its options no longer fit the attributes
        }
        kept.push(variant);
        keptIndex.push(index);
    });

    // ---- Across variants ----
    const labels = new Map<string, number>();
    const skus = new Map<string, number>();
    kept.forEach((v, i) => {
        const index = keptIndex[i];
        v.position = i;
        if (v.options.length === attributes.length) {
            const first = labels.get(v.label);
            if (first !== undefined) issues.push({ index, field: 'optionValues', message: `Same options as variant ${first + 1} (${v.label})` });
            else labels.set(v.label, index);
        }
        if (v.sku) {
            const key = v.sku.toLowerCase();
            const first = skus.get(key);
            if (first !== undefined) issues.push({ index, field: 'sku', message: `Variant ${first + 1} already uses this SKU` });
            else skus.set(key, index);
        }
    });

    const defaults = kept.filter((v) => v.isDefault);
    const anyActive = kept.some((v) => v.status === 'active');
    if (kept.length > 0 && (legacyDefaults || !strict) && defaults.length !== 1) {
        // Older clients don't send isDefault; stored data is repaired rather than rejected
        const pick = kept.find((v) => v.isDefault && v.status === 'active') || kept.find((v) => v.status === 'active') || kept[0];
        kept.forEach((v) => { v.isDefault = v === pick; });
    } else if (kept.length > 0 && defaults.length !== 1) {
        issues.push({ index: -1, field: 'isDefault', message: defaults.length === 0 ? 'Mark one variant as the default' : 'Only one variant can be the default' });
    }
    const theDefault = kept.findIndex((v) => v.isDefault);
    if (strict && theDefault !== -1 && anyActive && kept[theDefault].status !== 'active') {
        issues.push({ index: keptIndex[theDefault], field: 'isDefault', message: 'The default variant must be active' });
    }

    return { variants: kept, indexes: keptIndex, issues: strict ? issues : [] };
};

/** Product-level price and stock for a product with variants: the cheapest active selling price and the total stock. */
export const summarizeVariants = (variants: CleanVariant[], fallbackPrice = 0): { price: number; stock: number } => {
    const prices = variants
        .filter((v) => v.status === 'active' && v.price !== null && v.price > 0)
        .map((v) => v.price as number);
    return {
        price: prices.length > 0 ? Math.min(...prices) : fallbackPrice,
        stock: variants.reduce((sum, v) => sum + v.stock, 0)
    };
};

/** One readable sentence for a list of issues, naming the variant: "Variant 2 (150 g / Masala): Pick at least one image". */
export const describeIssues = (issues: VariantIssue[], variants: unknown[] | undefined): string => {
    const first = issues[0];
    if (!first) return '';
    const more = issues.length > 1 ? ` (and ${issues.length - 1} more problem${issues.length === 2 ? '' : 's'})` : '';
    if (first.index < 0) return `${first.message}${more}`;
    const raw = variants?.[first.index] as Record<string, unknown> | undefined;
    const name = typeof raw?.title === 'string' && raw.title.trim() ? ` (${raw.title.trim()})` : '';
    return `Variant ${first.index + 1}${name}: ${first.message}${more}`;
};
