import { Category, slugify } from '../models/category.model.js';
import { Product } from '../models/product.model.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import mongoose from 'mongoose';
import { escapeRegex } from '../utils/validate.js';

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

    const categories = await Category.find(filter).sort({ name: 1 });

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
