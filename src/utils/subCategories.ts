import { slugify } from '../models/category.model.js';

type SubCategoryLike = { _id?: unknown; name: string; slug: string };

/**
 * Finds a sub-category by name (any case) or slug. Products and query strings may use either,
 * so a value like "chips & crisps" or "chips-crisps" finds "Chips & Crisps".
 */
export const findSubCategory = <T extends SubCategoryLike>(subs: readonly T[], value: string): T | undefined => {
    const wanted = value.trim().toLowerCase();
    if (!wanted) return undefined;
    return subs.find((s) => s.name.toLowerCase() === wanted)
        ?? subs.find((s) => s.slug === slugify(wanted));
};

/**
 * The sub-category that already uses this name or slug in the category, other than `exceptId`:
 * two sub-categories of one category may not share either, or a product's `subCategory` would be ambiguous.
 */
export const conflictingSubCategory = <T extends SubCategoryLike>(
    subs: readonly T[],
    { name, slug }: { name?: string; slug?: string },
    exceptId?: string
): T | undefined => {
    const lowerName = name?.trim().toLowerCase();
    return subs.find((s) =>
        String(s._id) !== exceptId
        && ((lowerName !== undefined && s.name.toLowerCase() === lowerName) || (slug !== undefined && s.slug === slug))
    );
};
