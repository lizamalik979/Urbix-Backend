import mongoose from 'mongoose';

/**
 * Admin-managed storefront copy and imagery, one document per page or section.
 * `key` names the block (e.g. "product-listing"); `data` holds its fields, validated by the
 * content controller before it is saved.
 */
const siteContentSchema = new mongoose.Schema(
    {
        key: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            lowercase: true
        },
        data: {
            type: mongoose.Schema.Types.Mixed,
            default: {}
        }
    },
    { timestamps: true, minimize: false }
);

export const SiteContent = mongoose.model('SiteContent', siteContentSchema);
