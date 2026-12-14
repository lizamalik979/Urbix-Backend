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
 * Category Schema
 * Represents a product category. Categories are flat: there are no sub-categories.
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
});

export const Category = mongoose.model('Category', categorySchema);
export type CategoryDocument = HydratedDocumentFromSchema<typeof categorySchema>;
