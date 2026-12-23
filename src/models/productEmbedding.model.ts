import mongoose, { type HydratedDocumentFromSchema } from 'mongoose';

/**
 * One embedding per product for the shopping assistant's meaning-based search (services/assistant/search.ts).
 * Kept out of the product documents so product reads never carry a 768-number array.
 *
 * Only what doesn't change often is stored: the vector, the text it was made from (hashed, to know when to
 * redo it) and the category for pre-filtering. Price, stock, allergens and diet tags are always read live from
 * the product.
 *
 * Searched by the Atlas Vector Search index `assistant_product_vectors` (npm run assistant:index).
 */
const productEmbeddingSchema = new mongoose.Schema(
    {
        _id: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
        embedding: { type: [Number], required: true },
        category: { type: String, default: '' },
        subCategory: { type: String, default: '' },
        // sha256 of model, dimensions and text (utils/assistantCatalog.ts embeddingHash)
        textHash: { type: String, required: true },
        model: { type: String, required: true },
        // The product's updatedAt when this was made: newer products are re-checked by the sync
        productUpdatedAt: { type: Date, required: true }
    },
    { timestamps: true, versionKey: false }
);

export const ProductEmbedding = mongoose.model('ProductEmbedding', productEmbeddingSchema);
export type ProductEmbeddingDocument = HydratedDocumentFromSchema<typeof productEmbeddingSchema>;
