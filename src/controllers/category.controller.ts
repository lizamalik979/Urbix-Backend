import { Category, slugify } from '../models/category.model.js';
import { Product } from '../models/product.model.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import mongoose from 'mongoose';
import { escapeRegex } from '../utils/validate.js';
import { conflictingSubCategory } from '../utils/subCategories.js';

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

/**
 * Public Read: List Categories
 * GET /api/v1/category
 * Query params:
 *   - search=... (filters by name, slug or description)
 */
export const listCategories = asyncHandler(async (req, res) => {
    const { search } = req.query;

    const filter: Record<string, unknown> = {};
    const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 100) : '';
    if (cleanSearch) {
        const regex = new RegExp(escapeRegex(cleanSearch), 'i');
        filter.$or = [{ name: regex }, { slug: regex }, { description: regex }];
    }

    const categories = await Category.find(filter).sort({ name: 1, _id: 1 });

    res.status(200).json(
        new ApiResponse(200, categories, "Categories fetched successfully")
    );
});

/**
 * Public Read: Single Category Details
 * GET /api/v1/category/:id
 */
export const getCategoryById = asyncHandler(async (req, res) => {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid Category ID");
    }

    const category = await Category.findById(id);

    if (!category) {
        throw new ApiError(404, "Category not found");
    }

    res.status(200).json(
        new ApiResponse(200, category, "Category fetched successfully")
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

    // Verify slug uniqueness
    const existingSlug = await Category.findOne({ slug: finalSlug });
    if (existingSlug) {
        throw new ApiError(409, `A category with slug '${finalSlug}' already exists. Please provide a unique slug.`);
    }

    const category = await Category.create({
        name: cleanName,
        slug: finalSlug,
        description,
        image,
        emoji
    });

    res.status(201).json(
        new ApiResponse(201, category, "Category created successfully")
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

    if (typeof targetId !== 'string' || !mongoose.isValidObjectId(targetId)) {
        throw new ApiError(400, "Valid Category ID is required");
    }

    const category = await Category.findById(targetId);
    if (!category) {
        throw new ApiError(404, "Category not found");
    }

    // 1. Update Name (products store the category name as text, so a rename is cascaded below)
    const oldName = category.name;
    if (name) {
        category.name = name;
    }

    // 2. Update Slug if changed
    if (providedSlug) {
        const newSlug = slugify(providedSlug);
        if (newSlug !== category.slug) {
            const existingSlug = await Category.findOne({ slug: newSlug, _id: { $ne: category._id } });
            if (existingSlug) {
                throw new ApiError(409, `Slug '${newSlug}' is already taken by another category.`);
            }
            category.slug = newSlug;
        }
    }

    if (description !== undefined) category.description = description;
    if (image !== undefined) category.image = image;
    if (emoji !== undefined) category.emoji = emoji;

    await category.save();

    // Keep products pointing at the renamed category
    let movedProducts = 0;
    if (name && name !== oldName) {
        const renamed = await Product.updateMany({ category: oldName }, { $set: { category: category.name } });
        movedProducts = renamed.modifiedCount || 0;
    }

    res.status(200).json(
        new ApiResponse(
            200,
            category,
            movedProducts > 0
                ? `Category updated successfully. ${movedProducts} product(s) moved to the new name.`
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

    if (typeof targetId !== 'string' || !mongoose.isValidObjectId(targetId)) {
        throw new ApiError(400, "Valid Category ID is required");
    }

    const category = await Category.findById(targetId);
    if (!category) {
        throw new ApiError(404, "Category not found");
    }

    // Relational Integrity Check: Prevent deletion if products actively link to this category
    const linkedProductsCount = await Product.countDocuments({
        $or: [
            { category: category.name },
            { category: category.slug }
        ]
    });

    if (linkedProductsCount > 0) {
        throw new ApiError(
            400,
            `Cannot delete category '${category.name}': ${linkedProductsCount} product(s) are actively linked to it. Please reassign or delete those products first.`
        );
    }

    await Category.findByIdAndDelete(category._id);

    res.status(200).json(
        new ApiResponse(200, { id: category._id }, `Category '${category.name}' deleted successfully`)
    );
});

// ---------------------------------------------------------------------------------------------
// Sub-categories: one level below a category, stored in its `subCategories` list.
// Products link to one by NAME in `subCategory` (alongside the category name in `category`).
// ---------------------------------------------------------------------------------------------

const loadCategory = async (id: unknown) => {
    if (typeof id !== 'string' || !mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid Category ID");
    }
    const category = await Category.findById(id);
    if (!category) {
        throw new ApiError(404, "Category not found");
    }
    return category;
};

const loadSubCategory = async (categoryId: unknown, subId: unknown) => {
    const category = await loadCategory(categoryId);
    if (typeof subId !== 'string' || !mongoose.isValidObjectId(subId)) {
        throw new ApiError(400, "Invalid Sub-category ID");
    }
    const sub = category.subCategories.id(subId);
    if (!sub) {
        throw new ApiError(404, "Sub-category not found in this category");
    }
    return { category, sub };
};

/**
 * Public Read: List a Category's Sub-categories
 * GET /api/v1/category/:id/subcategories
 */
export const listSubCategories = asyncHandler(async (req, res) => {
    const category = await loadCategory(req.params.id);
    const subs = [...category.subCategories].sort((a, b) => a.name.localeCompare(b.name));

    res.status(200).json(
        new ApiResponse(200, subs, "Sub-categories fetched successfully")
    );
});

/**
 * Public Read: Single Sub-category
 * GET /api/v1/category/:id/subcategories/:subId
 */
export const getSubCategoryById = asyncHandler(async (req, res) => {
    const { sub } = await loadSubCategory(req.params.id, req.params.subId);

    res.status(200).json(
        new ApiResponse(200, sub, "Sub-category fetched successfully")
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

    const category = await loadCategory(req.params.id);
    const clash = conflictingSubCategory(category.subCategories, { name, slug });
    if (clash) {
        throw new ApiError(409, `'${category.name}' already has a sub-category '${clash.name}' with that name or slug.`);
    }

    category.subCategories.push({ name, slug, description, image, emoji });
    await category.save();
    const created = category.subCategories[category.subCategories.length - 1];

    res.status(201).json(
        new ApiResponse(201, created, "Sub-category created successfully")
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

    const { category, sub } = await loadSubCategory(req.params.id, req.params.subId);
    const newSlug = providedSlug ? slugify(providedSlug) : undefined;
    if (providedSlug && !newSlug) {
        throw new ApiError(400, "Valid sub-category slug could not be generated");
    }

    const clash = conflictingSubCategory(category.subCategories, { name: name || undefined, slug: newSlug }, String(sub._id));
    if (clash) {
        throw new ApiError(409, `'${category.name}' already has a sub-category '${clash.name}' with that name or slug.`);
    }

    const oldName = sub.name;
    if (name) sub.name = name;
    if (newSlug) sub.slug = newSlug;
    if (description !== undefined) sub.description = description;
    if (image !== undefined) sub.image = image;
    if (emoji !== undefined) sub.emoji = emoji;

    await category.save();

    // Products store the sub-category name as text, so a rename is cascaded
    let movedProducts = 0;
    if (name && name !== oldName) {
        const renamed = await Product.updateMany(
            { category: category.name, subCategory: oldName },
            { $set: { subCategory: sub.name } }
        );
        movedProducts = renamed.modifiedCount || 0;
    }

    res.status(200).json(
        new ApiResponse(
            200,
            sub,
            movedProducts > 0
                ? `Sub-category updated successfully. ${movedProducts} product(s) moved to the new name.`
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
    const { category, sub } = await loadSubCategory(req.params.id, req.params.subId);

    const linkedProductsCount = await Product.countDocuments({ category: category.name, subCategory: sub.name });
    if (linkedProductsCount > 0) {
        throw new ApiError(
            400,
            `Cannot delete sub-category '${sub.name}': ${linkedProductsCount} product(s) are linked to it. Please move or delete those products first.`
        );
    }

    category.subCategories.pull(sub._id);
    await category.save();

    res.status(200).json(
        new ApiResponse(200, { id: sub._id, categoryId: category._id }, `Sub-category '${sub.name}' deleted successfully`)
    );
});
