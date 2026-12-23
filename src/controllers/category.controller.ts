import { and, asc, count, eq, like, max, ne, or } from 'drizzle-orm';
import { slugify } from '../domain/categories.js';
import { db } from '../db/pool.js';
import { asId, newId } from '../db/ids.js';
import { withTransaction, changedRows, type Executor } from '../db/tx.js';
import { isDuplicateKey } from '../db/errors.js';
import { categories, subCategories, type CategoryRow, type SubCategoryRow } from '../db/schema/catalog.js';
import { products } from '../db/schema/products.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { conflictingSubCategory } from '../utils/subCategories.js';
import { categoryJson, findCategory, likeContains, loadSubCategories, subCategoryJson } from '../repositories/catalog.js';
import { clearProductListCache } from '../services/productListCache.js';

// Optional text field from the request body: undefined when absent, 400 when not text
const optionalText = (value: unknown, field: string, max: number): string | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' && typeof value !== 'number') {
        throw new ApiError(400, `${field} must be text`);
    }
    const out = String(value).trim();
    if (out.length > max) throw new ApiError(400, `${field} must be at most ${max} characters`);
    return out;
};

const slugTaken = async (exec: Executor, slug: string, exceptId?: string): Promise<boolean> => {
    const [row] = await exec
        .select({ _id: categories._id })
        .from(categories)
        .where(exceptId ? and(eq(categories.slug, slug), ne(categories._id, exceptId)) : eq(categories.slug, slug))
        .limit(1);
    return !!row;
};

/**
 * Public Read: List Categories
 * GET /api/v1/category
 * Query params:
 *   - search=... (filters by name, slug or description)
 */
export const listCategories = asyncHandler(async (req, res) => {
    const { search } = req.query;

    const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 100) : '';
    const pattern = cleanSearch ? likeContains(cleanSearch) : null;

    const rows = await db
        .select()
        .from(categories)
        .where(pattern ? or(like(categories.name, pattern), like(categories.slug, pattern), like(categories.description, pattern)) : undefined)
        .orderBy(asc(categories.name), asc(categories._id));
    const subs = await loadSubCategories(db, rows.map((c) => c._id));

    res.status(200).json(
        new ApiResponse(200, rows.map((c) => categoryJson(c, subs.get(c._id) ?? [])), "Categories fetched successfully")
    );
});

/**
 * Public Read: Single Category Details
 * GET /api/v1/category/:id
 */
export const getCategoryById = asyncHandler(async (req, res) => {
    const id = asId(req.params.id);

    if (!id) {
        throw new ApiError(400, "Invalid Category ID");
    }

    const found = await findCategory(db, id);

    if (!found) {
        throw new ApiError(404, "Category not found");
    }

    res.status(200).json(
        new ApiResponse(200, categoryJson(found.category, found.subs), "Category fetched successfully")
    );
});

/**
 * Admin ONLY: Create New Category
 * POST /api/v1/category
 */
export const createCategory = asyncHandler(async (req, res) => {
    const body = req.body || {};
    const cleanName = optionalText(body.name, 'name', 100);
    const providedSlug = optionalText(body.slug, 'slug', 120);
    const description = optionalText(body.description, 'description', 500) ?? '';
    const image = optionalText(body.image, 'image', 1000) ?? '';
    const emoji = optionalText(body.emoji, 'emoji', 16) ?? '';

    if (!cleanName) {
        throw new ApiError(400, "Category name is required");
    }

    const finalSlug = slugify(providedSlug || cleanName);

    if (!finalSlug) {
        throw new ApiError(400, "Valid category slug could not be generated");
    }

    const slugTakenError = () =>
        new ApiError(409, `A category with slug '${finalSlug}' already exists. Please provide a unique slug.`);

    // Verify slug uniqueness (the unique index catches a concurrent create)
    if (await slugTaken(db, finalSlug)) {
        throw slugTakenError();
    }

    const _id = newId();
    try {
        await db.insert(categories).values({ _id, name: cleanName, slug: finalSlug, description, image, emoji });
    } catch (err) {
        if (isDuplicateKey(err, 'uniq_categories_slug')) throw slugTakenError();
        throw err;
    }
    const created = await findCategory(db, _id);

    res.status(201).json(
        new ApiResponse(201, categoryJson(created!.category, created!.subs), "Category created successfully")
    );
});

/**
 * Admin ONLY: Update Category Details
 * PUT /api/v1/category/:id
 */
export const updateCategory = asyncHandler(async (req, res) => {
    const body = req.body || {};
    const targetId = req.params.id || body.id;
    const name = optionalText(body.name, 'name', 100);
    const providedSlug = optionalText(body.slug, 'slug', 120);
    const description = optionalText(body.description, 'description', 500);
    const image = optionalText(body.image, 'image', 1000);
    const emoji = optionalText(body.emoji, 'emoji', 16);

    const id = typeof targetId === 'string' ? asId(targetId) : null;
    if (!id) {
        throw new ApiError(400, "Valid Category ID is required");
    }

    const result = await withTransaction(async (tx) => {
        const found = await findCategory(tx, id, { forUpdate: true });
        if (!found) {
            throw new ApiError(404, "Category not found");
        }
        const { category } = found;

        const set: Partial<CategoryRow> = {};
        // 1. Update Name (products store the category name as text, so a rename is cascaded below)
        const oldName = category.name;
        if (name && name !== category.name) set.name = name;

        // 2. Update Slug if changed
        if (providedSlug) {
            const newSlug = slugify(providedSlug);
            if (newSlug !== category.slug) {
                if (await slugTaken(tx, newSlug, category._id)) {
                    throw new ApiError(409, `Slug '${newSlug}' is already taken by another category.`);
                }
                set.slug = newSlug;
            }
        }

        if (description !== undefined && description !== category.description) set.description = description;
        if (image !== undefined && image !== category.image) set.image = image;
        if (emoji !== undefined && emoji !== category.emoji) set.emoji = emoji;

        if (Object.keys(set).length > 0) {
            try {
                await tx.update(categories).set(set).where(eq(categories._id, category._id));
            } catch (err) {
                if (isDuplicateKey(err, 'uniq_categories_slug')) {
                    throw new ApiError(409, `Slug '${set.slug}' is already taken by another category.`);
                }
                throw err;
            }
        }

        // Keep products pointing at the renamed category
        let movedProducts = 0;
        if (set.name !== undefined) {
            const renamed = await tx.update(products).set({ category: set.name }).where(eq(products.category, oldName));
            movedProducts = changedRows(renamed);
            clearProductListCache();
        }

        const updated = await findCategory(tx, category._id);
        return { updated: updated!, movedProducts };
    });

    res.status(200).json(
        new ApiResponse(
            200,
            categoryJson(result.updated.category, result.updated.subs),
            result.movedProducts > 0
                ? `Category updated successfully. ${result.movedProducts} product(s) moved to the new name.`
                : "Category updated successfully"
        )
    );
});

/**
 * Admin ONLY: Delete Category
 * DELETE /api/v1/category/:id
 * Prevents deletion while products are linked to this category.
 */
export const deleteCategory = asyncHandler(async (req, res) => {
    const targetId = req.params.id || req.body?.id;

    const id = typeof targetId === 'string' ? asId(targetId) : null;
    if (!id) {
        throw new ApiError(400, "Valid Category ID is required");
    }

    const category = await withTransaction(async (tx) => {
        const [category] = await tx.select().from(categories).where(eq(categories._id, id)).limit(1).for('update');
        if (!category) {
            throw new ApiError(404, "Category not found");
        }

        // Relational Integrity Check: Prevent deletion if products actively link to this category
        const [{ n: linkedProductsCount }] = await tx
            .select({ n: count() })
            .from(products)
            .where(or(eq(products.category, category.name), eq(products.category, category.slug)));

        if (linkedProductsCount > 0) {
            throw new ApiError(
                400,
                `Cannot delete category '${category.name}': ${linkedProductsCount} product(s) are actively linked to it. Please reassign or delete those products first.`
            );
        }

        // Its sub-categories go with it (foreign key ON DELETE CASCADE), as they were stored inside it
        await tx.delete(categories).where(eq(categories._id, category._id));
        return category;
    });

    res.status(200).json(
        new ApiResponse(200, { id: category._id }, `Category '${category.name}' deleted successfully`)
    );
});

// ---------------------------------------------------------------------------------------------
// Sub-categories: one level below a category (table sub_categories, in list order).
// Products link to one by NAME in `subCategory` (alongside the category name in `category`).
// ---------------------------------------------------------------------------------------------

const categoryIdOf = (id: unknown): string => {
    const categoryId = typeof id === 'string' ? asId(id) : null;
    if (!categoryId) {
        throw new ApiError(400, "Invalid Category ID");
    }
    return categoryId;
};

const loadCategory = async (exec: Executor, id: unknown, forUpdate = false) => {
    const found = await findCategory(exec, categoryIdOf(id), { forUpdate });
    if (!found) {
        throw new ApiError(404, "Category not found");
    }
    return found;
};

const loadSubCategory = async (exec: Executor, categoryId: unknown, subId: unknown, forUpdate = false) => {
    const found = await loadCategory(exec, categoryId, forUpdate);
    const id = typeof subId === 'string' ? asId(subId) : null;
    if (!id) {
        throw new ApiError(400, "Invalid Sub-category ID");
    }
    const sub = found.subs.find((s) => s._id === id);
    if (!sub) {
        throw new ApiError(404, "Sub-category not found in this category");
    }
    return { ...found, sub };
};

// A change to a sub-category also counts as a change to its category (it was saved inside it)
const touchCategory = (exec: Executor, categoryId: string) =>
    exec.update(categories).set({ updatedAt: new Date() }).where(eq(categories._id, categoryId));

const clashError = (category: CategoryRow, clash: SubCategoryRow) =>
    new ApiError(409, `'${category.name}' already has a sub-category '${clash.name}' with that name or slug.`);

/**
 * Public Read: List a Category's Sub-categories
 * GET /api/v1/category/:id/subcategories
 */
export const listSubCategories = asyncHandler(async (req, res) => {
    const { subs } = await loadCategory(db, req.params.id);
    const sorted = [...subs].sort((a, b) => a.name.localeCompare(b.name));

    res.status(200).json(
        new ApiResponse(200, sorted.map(subCategoryJson), "Sub-categories fetched successfully")
    );
});

/**
 * Public Read: Single Sub-category
 * GET /api/v1/category/:id/subcategories/:subId
 */
export const getSubCategoryById = asyncHandler(async (req, res) => {
    const { sub } = await loadSubCategory(db, req.params.id, req.params.subId);

    res.status(200).json(
        new ApiResponse(200, subCategoryJson(sub), "Sub-category fetched successfully")
    );
});

/**
 * Admin ONLY: Add a Sub-category to a Category
 * POST /api/v1/category/:id/subcategories
 */
export const createSubCategory = asyncHandler(async (req, res) => {
    const body = req.body || {};
    const name = optionalText(body.name, 'name', 100);
    const providedSlug = optionalText(body.slug, 'slug', 120);
    const description = optionalText(body.description, 'description', 500) ?? '';
    const image = optionalText(body.image, 'image', 1000) ?? '';
    const emoji = optionalText(body.emoji, 'emoji', 16) ?? '';

    if (!name) {
        throw new ApiError(400, "Sub-category name is required");
    }
    const slug = slugify(providedSlug || name);
    if (!slug) {
        throw new ApiError(400, "Valid sub-category slug could not be generated");
    }
    const categoryId = categoryIdOf(req.params.id);

    const created = await withTransaction(async (tx) => {
        // The category row lock serialises sub-category changes, so two requests can't add the same name
        const { category, subs } = await loadCategory(tx, categoryId, true);
        const clash = conflictingSubCategory(subs, { name, slug });
        if (clash) {
            throw clashError(category, clash);
        }

        const [{ last }] = await tx
            .select({ last: max(subCategories.position) })
            .from(subCategories)
            .where(eq(subCategories.categoryId, category._id));
        const _id = newId();
        await tx.insert(subCategories).values({
            _id,
            categoryId: category._id,
            position: last === null ? 0 : Number(last) + 1,
            name,
            slug,
            description,
            image,
            emoji
        });
        await touchCategory(tx, category._id);
        const [row] = await tx.select().from(subCategories).where(eq(subCategories._id, _id));
        return row;
    });

    res.status(201).json(
        new ApiResponse(201, subCategoryJson(created), "Sub-category created successfully")
    );
});

/**
 * Admin ONLY: Update a Sub-category
 * PUT /api/v1/category/:id/subcategories/:subId
 * Renaming it also renames it on every product of the category that used the old name.
 */
export const updateSubCategory = asyncHandler(async (req, res) => {
    const body = req.body || {};
    const name = optionalText(body.name, 'name', 100);
    const providedSlug = optionalText(body.slug, 'slug', 120);
    const description = optionalText(body.description, 'description', 500);
    const image = optionalText(body.image, 'image', 1000);
    const emoji = optionalText(body.emoji, 'emoji', 16);

    const result = await withTransaction(async (tx) => {
        const { category, subs, sub } = await loadSubCategory(tx, req.params.id, req.params.subId, true);
        const newSlug = providedSlug ? slugify(providedSlug) : undefined;
        if (providedSlug && !newSlug) {
            throw new ApiError(400, "Valid sub-category slug could not be generated");
        }

        const clash = conflictingSubCategory(subs, { name: name || undefined, slug: newSlug }, sub._id);
        if (clash) {
            throw clashError(category, clash);
        }

        const oldName = sub.name;
        const set: Partial<SubCategoryRow> = {};
        if (name && name !== sub.name) set.name = name;
        if (newSlug && newSlug !== sub.slug) set.slug = newSlug;
        if (description !== undefined && description !== sub.description) set.description = description;
        if (image !== undefined && image !== sub.image) set.image = image;
        if (emoji !== undefined && emoji !== sub.emoji) set.emoji = emoji;

        if (Object.keys(set).length > 0) {
            await tx.update(subCategories).set(set).where(eq(subCategories._id, sub._id));
            await touchCategory(tx, category._id);
        }

        // Products store the sub-category name as text, so a rename is cascaded
        let movedProducts = 0;
        if (set.name !== undefined) {
            const renamed = await tx
                .update(products)
                .set({ subCategory: set.name })
                .where(and(eq(products.category, category.name), eq(products.subCategory, oldName)));
            movedProducts = changedRows(renamed);
            clearProductListCache();
        }

        const [updated] = await tx.select().from(subCategories).where(eq(subCategories._id, sub._id));
        return { updated, movedProducts };
    });

    res.status(200).json(
        new ApiResponse(
            200,
            subCategoryJson(result.updated),
            result.movedProducts > 0
                ? `Sub-category updated successfully. ${result.movedProducts} product(s) moved to the new name.`
                : "Sub-category updated successfully"
        )
    );
});

/**
 * Admin ONLY: Remove a Sub-category
 * DELETE /api/v1/category/:id/subcategories/:subId
 * Refused while products are linked to it.
 */
export const deleteSubCategory = asyncHandler(async (req, res) => {
    const { category, sub } = await withTransaction(async (tx) => {
        const found = await loadSubCategory(tx, req.params.id, req.params.subId, true);
        const { category, sub } = found;

        const [{ n: linkedProductsCount }] = await tx
            .select({ n: count() })
            .from(products)
            .where(and(eq(products.category, category.name), eq(products.subCategory, sub.name)));
        if (linkedProductsCount > 0) {
            throw new ApiError(
                400,
                `Cannot delete sub-category '${sub.name}': ${linkedProductsCount} product(s) are linked to it. Please move or delete those products first.`
            );
        }

        await tx.delete(subCategories).where(eq(subCategories._id, sub._id));
        await touchCategory(tx, category._id);
        return found;
    });

    res.status(200).json(
        new ApiResponse(200, { id: sub._id, categoryId: category._id }, `Sub-category '${sub.name}' deleted successfully`)
    );
});
