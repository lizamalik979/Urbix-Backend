/**
 * The product columns derived from name and variants, and the product's search terms: what the old model's
 * pre-validate hook kept in `search`. EVERY code path that writes a product's name or variants must save
 * these with it, in the same statement or transaction (saveProductSearchTerms), or catalogue search and the
 * discount filter go stale. Stock-only changes (orders) don't touch them.
 */
import { eq } from 'drizzle-orm';
import { productSearchFields } from '../utils/productSearch.js';
import { products, productSearchTerms } from './schema/products.js';
import type { Executor } from './tx.js';

export interface DerivedProductColumns {
    searchVersion: number;
    searchName: string;
    searchSkuText: string;
    maxActiveVariantDiscount: number;
}

type VariantLike = { status?: unknown; discountPercent?: unknown; sku?: unknown };

/** Highest discountPercent among active variants (0 without any): the "discount at least x%" filter's variant branch. */
export const maxActiveVariantDiscount = (variants: readonly unknown[] | null | undefined): number => {
    let max = 0;
    for (const v of (variants ?? []) as VariantLike[]) {
        if (v && v.status === 'active' && typeof v.discountPercent === 'number' && v.discountPercent > max) max = v.discountPercent;
    }
    return max;
};

/** The derived columns for a products row with this name and these variants. */
export const derivedProductColumns = (name: unknown, variants: readonly unknown[] | null | undefined): DerivedProductColumns => {
    const fields = productSearchFields(name, variants ?? []);
    return {
        searchVersion: fields.v,
        searchName: fields.name,
        searchSkuText: fields.skuText,
        maxActiveVariantDiscount: maxActiveVariantDiscount(variants),
    };
};

/** The product_search_terms rows: one per name token ('token') and per normalised SKU ('sku'), de-duplicated. */
export const productSearchTermRows = (
    productId: string,
    name: unknown,
    variants: readonly unknown[] | null | undefined,
): Array<typeof productSearchTerms.$inferInsert> => {
    const fields = productSearchFields(name, variants ?? []);
    const rows: Array<typeof productSearchTerms.$inferInsert> = [];
    const seen = new Set<string>();
    for (const [kind, values] of [['token', fields.tokens], ['sku', fields.skus]] as const) {
        for (const value of values) {
            const key = `${kind}\u0000${value}`;
            if (!value || seen.has(key)) continue;
            seen.add(key);
            // The column holds 255 characters; longer terms can't be matched exactly anyway
            rows.push({ productId, kind, value: [...value].slice(0, 255).join('') });
        }
    }
    return rows;
};

/** Replaces a product's search terms (call in the transaction that writes its name or variants). */
export const saveProductSearchTerms = async (
    exec: Executor,
    productId: string,
    name: unknown,
    variants: readonly unknown[] | null | undefined,
): Promise<void> => {
    await exec.delete(productSearchTerms).where(eq(productSearchTerms.productId, productId));
    const rows = productSearchTermRows(productId, name, variants);
    if (rows.length > 0) await exec.insert(productSearchTerms).values(rows);
};

/** Re-derives and saves everything for one product from its stored name and variants (repair / backfill). */
export const refreshProductDerived = async (exec: Executor, productId: string): Promise<boolean> => {
    const [row] = await exec.select({ name: products.name, variants: products.variants }).from(products).where(eq(products._id, productId)).limit(1);
    if (!row) return false;
    await exec.update(products).set(derivedProductColumns(row.name, row.variants)).where(eq(products._id, productId));
    await saveProductSearchTerms(exec, productId, row.name, row.variants);
    return true;
};
