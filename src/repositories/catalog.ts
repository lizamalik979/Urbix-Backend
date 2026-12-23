/**
 * Catalogue area: categories and their sub-categories as the API returns them, and small SQL helpers shared by
 * the category, review and marketing controllers.
 */
import { asc, eq, inArray, type SQL } from 'drizzle-orm';
import { categories, subCategories, type CategoryRow, type SubCategoryRow } from '../db/schema/catalog.js';
import type { Executor } from '../db/tx.js';

/** `%text%` for LIKE, with LIKE's own wildcards and the escape character escaped (MySQL's default escape is \). */
export const likeContains = (text: string): string => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/** The rows of a raw `exec.execute(sql…)` (mysql2 returns [rows, fields]). */
export const rowsOf = <T>(result: unknown): T[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result) as T[];

/** Runs a raw query and returns its rows. */
export const selectRows = async <T>(exec: Executor, query: SQL): Promise<T[]> => rowsOf<T>(await exec.execute(query));

/** A JSON value from raw SQL: MariaDB may hand back JSON text, MySQL the parsed value. */
export const jsonValue = (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
};

export interface SubCategoryJson {
    _id: string;
    id: string;
    name: string;
    slug: string;
    description: string;
    image: string;
    emoji: string;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface CategoryJson {
    _id: string;
    id: string;
    name: string;
    slug: string;
    description: string;
    image: string;
    emoji: string;
    subCategories: SubCategoryJson[];
    createdAt: Date;
    updatedAt: Date;
}

/**
 * A sub-category as the category model's toJSON gave it (virtuals on: `id` next to `_id`). Older sub-categories
 * have no timestamps; they are left out then, as before.
 */
export const subCategoryJson = (s: SubCategoryRow): SubCategoryJson => ({
    _id: s._id,
    name: s.name,
    slug: s.slug,
    description: s.description,
    image: s.image,
    emoji: s.emoji,
    ...(s.createdAt ? { createdAt: s.createdAt } : {}),
    ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
    id: s._id,
});

/** A category with its sub-categories (in list order), as the category model's toJSON gave it. */
export const categoryJson = (c: CategoryRow, subs: readonly SubCategoryRow[]): CategoryJson => ({
    _id: c._id,
    name: c.name,
    slug: c.slug,
    description: c.description,
    image: c.image,
    emoji: c.emoji,
    subCategories: subs.map(subCategoryJson),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    id: c._id,
});

/** The sub-categories of the given categories in list order, grouped by category id (one query). */
export const loadSubCategories = async (exec: Executor, categoryIds: readonly string[]): Promise<Map<string, SubCategoryRow[]>> => {
    const byCategory = new Map<string, SubCategoryRow[]>(categoryIds.map((id) => [id, []]));
    if (categoryIds.length === 0) return byCategory;
    const rows = await exec
        .select()
        .from(subCategories)
        .where(inArray(subCategories.categoryId, [...categoryIds]))
        .orderBy(asc(subCategories.categoryId), asc(subCategories.position), asc(subCategories._id));
    for (const row of rows) byCategory.get(row.categoryId)?.push(row);
    return byCategory;
};

/** One category row with its sub-categories, or null. `forUpdate` locks the category row (serialises its edits). */
export const findCategory = async (
    exec: Executor,
    id: string,
    { forUpdate = false }: { forUpdate?: boolean } = {},
): Promise<{ category: CategoryRow; subs: SubCategoryRow[] } | null> => {
    const query = exec.select().from(categories).where(eq(categories._id, id)).limit(1);
    const [category] = forUpdate ? await query.for('update') : await query;
    if (!category) return null;
    const subs = (await loadSubCategories(exec, [category._id])).get(category._id) ?? [];
    return { category, subs };
};
