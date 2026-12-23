/**
 * Variant pricing shared by cart/order code.
 * Keep in sync with the storefront (urbix-frontend/src/lib/catalog.ts) — it must show exactly what checkout charges.
 *
 * A cart line's variant label is the selected value of every attribute, in attribute order,
 * joined with " / " (e.g. "M" or "40mm / Obsidian"). Legacy products without attributes use the size alone.
 */
export const VARIANT_SEPARATOR = ' / ';

type ListLike<T> = Iterable<T> | ArrayLike<T> | null | undefined;

export interface ProductAttribute {
    name: string;
    values: ListLike<string>;
}

export interface VariantPrice {
    attribute: string;
    value: string;
    priceDelta?: number | null;
}

export interface VariantImageLink {
    attribute: string;
    value: string;
    image: string;
}

/** One purchasable combination with its own price, stock and photos (see models/product.model.ts). */
export interface ProductVariant {
    options?: ListLike<{ name: string; value: string }>;
    /** Option values in attribute order joined with VARIANT_SEPARATOR. */
    label: string;
    sku?: string | null;
    /** The selling price. */
    price?: number | string | null;
    /** With an MRP the shopper pays exactly `price`; without one the product discount applies to it. */
    mrp?: number | string | null;
    /** Only active variants (or ones stored before statuses existed) can be bought. */
    status?: string | null;
    stock?: number | string | null;
    images?: ListLike<string>;
}

/** True when shoppers can buy this variant. */
export const isPurchasableVariant = (variant: ProductVariant | null | undefined): boolean =>
    Boolean(variant) && (!variant!.status || variant!.status === 'active');

/** The variant's MRP when it has one above its selling price, else null. */
const variantMrp = (variant: ProductVariant): number | null => {
    const mrp = Number(variant.mrp);
    return Number.isFinite(mrp) && mrp > 0 && mrp >= (Number(variant.price) || 0) ? roundMoney(mrp) : null;
};

/** The product fields pricing needs; satisfied by Product documents, lean results and plain objects. */
export interface PricingProduct {
    name?: string | null;
    price?: number | string | null;
    discount?: number | string | null;
    attributes?: ListLike<ProductAttribute>;
    sizes?: ListLike<string>;
    variantPrices?: ListLike<VariantPrice>;
    variantImages?: ListLike<VariantImageLink>;
    variants?: ListLike<ProductVariant>;
    image?: ListLike<unknown>;
}

const roundMoney = (n: unknown): number => Math.round((Number(n) || 0) * 100) / 100;

const toPlainArray = <T>(arr: ListLike<T>): T[] => (Array.isArray(arr) ? arr : arr ? Array.from(arr) : []);

// Options a shopper chooses from; legacy products with only a `sizes` list behave like one "Size" option
export const getEffectiveAttributes = (product: PricingProduct | null | undefined): ProductAttribute[] => {
    const attributes = toPlainArray(product?.attributes).filter((a) => toPlainArray(a.values).length > 0);
    if (attributes.length > 0) return attributes;
    const sizes = toPlainArray(product?.sizes);
    return sizes.length > 0 ? [{ name: 'Size', values: sizes }] : [];
};

// Map of attribute name → selected value parsed from a variant label
export const parseVariantLabel = (product: PricingProduct | null | undefined, label: unknown): Record<string, string> => {
    const attributes = getEffectiveAttributes(product);
    const parts = String(label || '').split(VARIANT_SEPARATOR).map((p) => p.trim());
    const selected: Record<string, string> = {};
    attributes.forEach((attr, i) => {
        const values = toPlainArray(attr.values);
        if (values.includes(parts[i])) {
            selected[attr.name] = parts[i];
        } else {
            const match = parts.find((p) => values.includes(p));
            if (match) selected[attr.name] = match;
        }
    });
    return selected;
};

/** True when the product sells explicit variants (each with its own price, stock and photos). */
export const hasVariants = (product: PricingProduct | null | undefined): boolean => toPlainArray(product?.variants).length > 0;

/** The canonical label for a full selection (values in attribute order), or null if an attribute is unselected. */
export const canonicalVariantLabel = (product: PricingProduct | null | undefined, label: unknown): string | null => {
    const attributes = getEffectiveAttributes(product);
    const selected = parseVariantLabel(product, label);
    if (attributes.length === 0 || attributes.some((a) => !selected[a.name])) return null;
    return attributes.map((a) => selected[a.name]).join(VARIANT_SEPARATOR);
};

/**
 * The variant this label selects; undefined when the product has no variants or doesn't sell that combination
 * (draft and hidden variants aren't sold).
 */
export const findVariant = (product: PricingProduct | null | undefined, label: unknown): ProductVariant | undefined => {
    const variants = toPlainArray(product?.variants);
    if (variants.length === 0) return undefined;
    const canonical = canonicalVariantLabel(product, label);
    return canonical === null ? undefined : variants.find((v) => v.label === canonical && isPurchasableVariant(v));
};

/** Units in stock for the selected variant; undefined when the product has no variants. */
export const getVariantStock = (product: PricingProduct | null | undefined, label: unknown): number | undefined => {
    if (!hasVariants(product)) return undefined;
    const variant = findVariant(product, label);
    return variant ? Math.max(0, Math.floor(Number(variant.stock) || 0)) : 0;
};

// Why this label isn't a purchasable option of the product, or null if it is
export const getVariantLabelError = (product: PricingProduct, label: unknown): string | null => {
    if (typeof label !== 'string' || !label.trim() || label.includes('.') || label.startsWith('$')) {
        return 'Invalid product option';
    }
    const attributes = getEffectiveAttributes(product);
    if (attributes.length > 0) {
        const selected = parseVariantLabel(product, label);
        const missing = attributes.find((a) => !selected[a.name]);
        if (missing) return `Please select a ${missing.name} for '${product.name}'`;
        if (hasVariants(product) && !findVariant(product, label)) {
            return `'${String(label)}' isn't available for '${product.name}'`;
        }
        return null;
    }
    return label === 'Standard' ? null : 'Invalid product option';
};

// The size value tracked in sizeStock for this label, if any
export const getVariantSizeValue = (product: PricingProduct, label: unknown): string | null => {
    // Products with variants track stock per variant, not per size
    if (hasVariants(product)) return null;
    const selected = parseVariantLabel(product, label);
    const sizeAttr = getEffectiveAttributes(product).find((a) => ['size', 'sizes'].includes(String(a.name).toLowerCase()));
    return sizeAttr && selected[sizeAttr.name] ? selected[sizeAttr.name] : null;
};

// Price before discount: the variant's MRP or own price, else base price plus the adjustment of every selected option
export const getVariantListPrice = (product: PricingProduct | null | undefined, label: unknown): number => {
    const variant = findVariant(product, label);
    if (variant) return Math.max(0, variantMrp(variant) ?? roundMoney(variant.price));
    const selected = parseVariantLabel(product, label);
    const adjustments = toPlainArray(product?.variantPrices).reduce((sum, vp) => (
        selected[vp.attribute] === vp.value ? sum + (Number(vp.priceDelta) || 0) : sum
    ), 0);
    return Math.max(0, roundMoney((Number(product?.price) || 0) + adjustments));
};

// What the customer pays per unit. A variant with an MRP sells at its selling price (its discount is the gap to
// the MRP); otherwise the product discount applies to the list price, as it always has.
export const getUnitPrice = (product: PricingProduct | null | undefined, label: unknown): number => {
    const variant = findVariant(product, label);
    if (variant && variantMrp(variant) !== null) return Math.max(0, roundMoney(variant.price));
    const discount = Math.min(100, Math.max(0, Number(product?.discount) || 0));
    return roundMoney(getVariantListPrice(product, label) * (1 - discount / 100));
};

const getImageSrc = (img: unknown): unknown => (typeof img === 'object' && (img as { src?: unknown } | null)?.src ? (img as { src: unknown }).src : img);

/**
 * Photo of the chosen option: the variant's first photo when it has one, else the admin-assigned link when there is one, otherwise photos paired
 * with a non-size attribute by position when the counts match. Falls back to the main photo.
 * Same rule as getVariantImageLinks in frontend/src/utils/pricing.js.
 */
export const getVariantImage = (product: PricingProduct | null | undefined, label: unknown): string | undefined => {
    const images = toPlainArray(product?.image).map(getImageSrc).filter(Boolean) as string[];
    const variantCover = toPlainArray(findVariant(product, label)?.images).find((img) => images.includes(img));
    if (variantCover) return variantCover;
    const selected = parseVariantLabel(product, label);
    let links = toPlainArray(product?.variantImages).filter((l) => images.includes(l.image));
    if (links.length === 0 && toPlainArray(product?.variantImages).length === 0 && images.length > 1) {
        const match = getEffectiveAttributes(product).find((a) => (
            !['size', 'sizes'].includes(String(a.name).toLowerCase()) && toPlainArray(a.values).length === images.length
        ));
        links = match ? toPlainArray(match.values).map((value, i): VariantImageLink => ({ attribute: match.name, value, image: images[i] })) : [];
    }
    const link = links.find((l) => selected[l.attribute] === l.value);
    return link ? link.image : images[0];
};

/** The product fields `getAvailableStock` reads, besides the pricing ones. */
export interface StockProduct extends PricingProduct {
    stock?: number | null;
    sizeStock?: Map<string, number> | Record<string, number> | null;
}

/**
 * Units available for this option: the variant's stock, else per-size stock when tracked, else total stock.
 * Shared by the cart (what may be added) and the shopping assistant (what it calls in stock).
 */
export const getAvailableStock = (product: StockProduct, label: unknown): number => {
    const total = product.stock !== undefined && product.stock !== null ? product.stock : 50;
    const perVariant = getVariantStock(product, label);
    if (perVariant !== undefined) return Math.min(total, perVariant);
    const sizeValue = getVariantSizeValue(product, label);
    if (!sizeValue || !product.sizeStock) return total;
    // Hydrated documents hold a Map; plain objects (e.g. lean results) hold a record
    const sizeStock = product.sizeStock;
    const perSize = sizeStock instanceof Map ? sizeStock.get(sizeValue) : sizeStock[sizeValue];
    return perSize !== undefined ? Math.min(total, perSize) : total;
};
