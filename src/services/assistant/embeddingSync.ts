import type { Types } from 'mongoose';
import { Product } from '../../models/product.model.js';
import { ProductEmbedding } from '../../models/productEmbedding.model.js';
import { embeddingHash, embeddingText, type CatalogProduct } from '../../utils/assistantCatalog.js';
import { logger } from '../../utils/logger.js';
import { withJobLock } from '../jobLock.js';
import { assistantConfig } from './config.js';
import { embedTexts } from './gemini.js';
import { ASSISTANT_PRODUCT_PROJECTION } from './search.js';

/**
 * Keeps productembeddings in step with the catalogue:
 *   - products with no embedding, or changed since theirs was made (updatedAt), are re-checked;
 *     only those whose embedding text (or model / size) actually changed are sent to Gemini
 *   - embeddings of deleted products are removed
 *
 * Idempotent and safe to run on several instances at once (job lock). Run by `npm run assistant:embed`
 * and every ASSISTANT_EMBED_SYNC_MINUTES on long-lived servers (server.ts).
 */
const BATCH = 50;

export interface EmbeddingSyncResult {
    checked: number;
    embedded: number;
    unchanged: number;
    removed: number;
    stoppedEarly: boolean;
}

export async function syncProductEmbeddings({ shouldStop = () => false }: { shouldStop?: () => boolean } = {}): Promise<EmbeddingSyncResult> {
    const model = assistantConfig.embeddingModel;
    const dimensions = assistantConfig.embeddingDimensions;
    const result: EmbeddingSyncResult = { checked: 0, embedded: 0, unchanged: 0, removed: 0, stoppedEarly: false };

    const existing = new Map(
        (await ProductEmbedding.find({}, { textHash: 1, productUpdatedAt: 1 }).lean())
            .map((e) => [String(e._id), e])
    );

    const cursor = Product.find({}, { ...ASSISTANT_PRODUCT_PROJECTION, updatedAt: 1 }).lean<(CatalogProduct & { updatedAt?: Date })[]>().cursor();
    const live = new Set<string>();
    let batch: { product: CatalogProduct & { updatedAt?: Date }; text: string; hash: string }[] = [];

    const flush = async () => {
        if (batch.length === 0) return;
        const vectors = await embedTexts(batch.map((b) => b.text), 'RETRIEVAL_DOCUMENT');
        await ProductEmbedding.bulkWrite(batch.map((b, i) => ({
            updateOne: {
                filter: { _id: b.product._id as Types.ObjectId },
                update: {
                    embedding: vectors[i],
                    category: b.product.category ?? '',
                    subCategory: b.product.subCategory ?? '',
                    textHash: b.hash,
                    model,
                    productUpdatedAt: b.product.updatedAt ?? new Date()
                },
                upsert: true
            }
        })));
        result.embedded += batch.length;
        batch = [];
    };

    for await (const product of cursor) {
        const id = String(product._id);
        live.add(id);
        const current = existing.get(id);
        const updatedAt = product.updatedAt ?? new Date(0);
        if (current && current.productUpdatedAt && current.productUpdatedAt >= updatedAt) continue;

        result.checked++;
        const text = embeddingText(product);
        const hash = embeddingHash(text, model, dimensions);
        if (current?.textHash === hash) {
            // Changed, but not in a way the embedding sees (e.g. price or stock): just note we've seen it
            await ProductEmbedding.updateOne({ _id: product._id as Types.ObjectId }, { $set: { productUpdatedAt: updatedAt, category: product.category ?? '', subCategory: product.subCategory ?? '' } });
            result.unchanged++;
            continue;
        }
        batch.push({ product, text, hash });
        if (batch.length >= BATCH) await flush();
        if (shouldStop()) {
            result.stoppedEarly = true;
            break;
        }
    }
    await cursor.close();
    await flush();

    // Only safe to delete when we've seen the whole catalogue
    if (!result.stoppedEarly) {
        const gone = [...existing.keys()].filter((id) => !live.has(id));
        if (gone.length) result.removed = (await ProductEmbedding.deleteMany({ _id: { $in: gone } })).deletedCount ?? 0;
    }
    return result;
}

/** The sync under a job lock, for timers on every instance; logs instead of throwing. */
export const runEmbeddingSync = async (): Promise<void> => {
    try {
        await withJobLock('assistant-embedding-sync', { ttlMs: 15 * 60 * 1000 }, ({ shouldStop }) => syncProductEmbeddings({ shouldStop }));
    } catch (err) {
        logger.error('assistant.embedding_sync_failed', { err });
    }
};

/** The Atlas Vector Search index definition for productembeddings. */
export const vectorIndexDefinition = () => ({
    fields: [
        { type: 'vector', path: 'embedding', numDimensions: assistantConfig.embeddingDimensions, similarity: 'cosine' },
        { type: 'filter', path: 'category' },
        { type: 'filter', path: 'subCategory' }
    ]
});
