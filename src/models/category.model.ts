import mongoose, { type HydratedDocumentFromSchema } from 'mongoose';

/**
 * Slugify utility helper
 */
export const slugify = (text: string = ''): string => {
    return text
        .toString()
        .toLowerCase()
        .trim()
        .replace(/[^\w\s-]/g, '')   // Remove invalid chars
        .replace(/[\s_-]+/g, '-')    // Swap whitespace/underscores for single hyphen
        .replace(/^-+|-+$/g, '');    // Trim leading/trailing hyphens
};

/**
 * Sub-category: one level below a category (e.g. Snacks → Chips & Crisps), stored inside its category.
 * Products store the sub-category NAME as text in `subCategory`, next to the category name.
 * Slugs are unique within their category (checked in the category controller).
 */
const subCategorySchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, 'Sub-category name is required'],
            trim: true,
            maxlength: 100
        },
        slug: {
            type: String,
            required: [true, 'Sub-category slug is required'],
            trim: true,
            lowercase: true
        },
        description: { type: String, default: '', trim: true, maxlength: 500 },
        image: { type: String, default: '', trim: true },
        emoji: { type: String, default: '', trim: true }
    },
    { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/**
 * Category Schema
 * Represents a product category, with an optional list of sub-categories (one level deep).
 */
const categorySchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, 'Category name is required'],
            trim: true,
            maxlength: 100,
            index: true
        },
        slug: {
            type: String,
            required: [true, 'Category slug is required'],
            unique: true,
            trim: true,
            lowercase: true,
            index: true
        },
        description: {
            type: String,
            default: '',
            trim: true,
            maxlength: 500
        },
        image: {
            type: String,
            default: '',
            trim: true
        },
        emoji: {
            type: String,
            default: '',
            trim: true
        },
        subCategories: {
            type: [subCategorySchema],
            default: []
        }
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true }
    }
);

// Pre-validate hook: auto-generate slug from name if not provided
categorySchema.pre('validate', function () {
    if (!this.slug && this.name) {
        this.slug = slugify(this.name);
    } else if (this.slug) {
        this.slug = slugify(this.slug);
    }
    for (const sub of this.subCategories ?? []) {
        sub.slug = slugify(sub.slug || sub.name);
    }
});

export const Category = mongoose.model('Category', categorySchema);
export type CategoryDocument = HydratedDocumentFromSchema<typeof categorySchema>;
