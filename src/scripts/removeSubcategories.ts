/**
 * One-time migration: remove sub-categories from the catalog.
 *
 * - Sub-category documents (categories with a parentCategory) are deleted, unless a product
 *   uses one as its main `category`; those are kept and become ordinary categories.
 *   Pass --keep-all to keep every sub-category as an ordinary category instead.
 * - `parentCategory` is removed from every category.
 * - `subCategory` is removed from every product.
 * - Indexes on those fields are dropped.
 * Order line items keep their historical `subCategory` snapshot; the API no longer reads it.
 *
 * Usage (after `npm run build`):
 *   npm run migrate:remove-subcategories              # dry run: reports what would change
 *   npm run migrate:remove-subcategories -- --apply   # writes the changes
 */

import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const keepAll = args.includes('--keep-all');

const connectionStringFor = (uri: string, dbName: string): string => {
    if (uri.includes('?')) {
        const [base, query] = uri.split('?');
        const cleanBase = base.replace(/\/+$/, '');
        return cleanBase.endsWith(`/${dbName}`) ? `${cleanBase}?${query}` : `${cleanBase}/${dbName}?${query}`;
    }
    const cleanBase = uri.replace(/\/+$/, '');
    return cleanBase.endsWith(`/${dbName}`) ? cleanBase : `${cleanBase}/${dbName}`;
};

const dropIndexesOn = async (collection: mongoose.mongo.Collection, field: string): Promise<string[]> => {
    const indexes = await collection.indexes();
    const names = indexes
        .filter((idx) => idx.name && idx.name !== '_id_' && Object.keys(idx.key || {}).includes(field))
        .map((idx) => idx.name as string);
    if (apply) {
        for (const name of names) await collection.dropIndex(name);
    }
    return names;
};

const run = async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    const dbName = process.env.DB_NAME || 'ecommerceDB';

    await mongoose.connect(connectionStringFor(uri, dbName), { serverSelectionTimeoutMS: 8000 });
    const db = mongoose.connection.db!;
    const categories = db.collection('categories');
    const products = db.collection('products');

    console.log(apply ? 'APPLYING changes' : 'DRY RUN (pass --apply to write changes)');

    // 1. Sub-category documents
    const subs = await categories.find({ parentCategory: { $nin: [null, ''] } }).toArray();
    const toDelete: typeof subs = [];
    const toKeep: typeof subs = [];
    for (const sub of subs) {
        const usedAsCategory = await products.countDocuments({ category: { $in: [sub.name, sub.slug] } });
        if (keepAll || usedAsCategory > 0) toKeep.push(sub);
        else toDelete.push(sub);
    }
    console.log(`Sub-categories found: ${subs.length}`);
    console.log(`  delete (${toDelete.length}): ${toDelete.map((c) => c.name).join(', ') || '-'}`);
    console.log(`  keep as categories (${toKeep.length}): ${toKeep.map((c) => c.name).join(', ') || '-'}`);

    // 2. Products carrying a subCategory value
    const productsWithSub = await products.countDocuments({ subCategory: { $exists: true } });
    console.log(`Products with a subCategory field: ${productsWithSub}`);

    if (apply) {
        if (toDelete.length > 0) {
            await categories.deleteMany({ _id: { $in: toDelete.map((c) => c._id) } });
        }
        const cats = await categories.updateMany({ parentCategory: { $exists: true } }, { $unset: { parentCategory: '' } });
        const prods = await products.updateMany({ subCategory: { $exists: true } }, { $unset: { subCategory: '' } });
        console.log(`Deleted ${toDelete.length} sub-categories; cleared parentCategory on ${cats.modifiedCount} categories; cleared subCategory on ${prods.modifiedCount} products`);
    }

    // 3. Indexes on the removed fields
    const catIdx = await dropIndexesOn(categories, 'parentCategory');
    const prodIdx = await dropIndexesOn(products, 'subCategory');
    console.log(`${apply ? 'Dropped' : 'Would drop'} indexes: ${[...catIdx, ...prodIdx].join(', ') || 'none'}`);

    await mongoose.disconnect();
};

run().catch(async (err) => {
    console.error(err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
