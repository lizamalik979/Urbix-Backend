/**
 * Export the catalogue to a CSV, or upload one, from the command line: the same code as the admin endpoints
 * GET /product/bulk-export and POST /product/bulk-upload.
 *
 *   npm run products:export                              # → exports/products-<date>.csv
 *   npm run products:export -- --out=my.csv --category="Drinks,Fats & Oils"
 *   npm run products:import -- --file=my.csv --dry-run   # preview: what would be created / updated
 *   npm run products:import -- --file=my.csv             # apply (all or nothing)
 *   npm run products:import -- --file=my.csv --create-categories
 *
 * Rows with a productId (written by the export) update that product; rows without one create products.
 */
import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import mongoose from 'mongoose';
import { connectDB } from '../db/MongoDB.js';
import { Product } from '../models/product.model.js';
import { productsToCsv, type ExportableProduct } from '../utils/productCsv.js';
import { importProductsCsv, formatImportError } from '../services/productImport.js';

const arg = (name: string): string | undefined => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : undefined;
};
const has = (name: string): boolean => process.argv.includes(`--${name}`);

const exportCsv = async () => {
    const categories = (arg('category') ?? '').split(',').map((c) => c.trim()).filter(Boolean);
    const products = await Product.find(categories.length ? { category: { $in: categories } } : {})
        .sort({ category: 1, name: 1, _id: 1 })
        .collation({ locale: 'en', strength: 2 })
        .lean<ExportableProduct[]>();
    const { csv, exported, skipped } = productsToCsv(products);
    const out = path.resolve(arg('out') ?? `exports/products-${new Date().toISOString().slice(0, 10)}.csv`);
    await fs.mkdir(path.dirname(out), { recursive: true });
    await fs.writeFile(out, csv);
    console.log(`Exported ${exported} products to ${out}`);
    if (skipped.length) console.warn(`Not exported (the CSV can't describe them without losing data): ${skipped.join(', ')}`);
};

const importCsv = async () => {
    const file = arg('file');
    if (!file) throw new Error('Pass --file=<path to the CSV>');
    const dryRun = has('dry-run');
    const report = await importProductsCsv(await fs.readFile(path.resolve(file), 'utf8'), { dryRun, createCategories: has('create-categories') });

    if (report.errors.length > 0) {
        console.error(`${report.errors.length} problem(s); nothing was imported:`);
        for (const e of report.errors) console.error(`  ${formatImportError(e)}`);
        process.exitCode = 1;
        return;
    }
    const would = (done: string, todo: string) => (dryRun ? todo : done);
    console.log(`${dryRun ? 'Dry run, nothing written. ' : ''}${report.rows} rows:`);
    console.log(`  ${report.created.length} ${would('created', 'to create')}${report.created.length ? `: ${report.created.map((c) => c.name).join(', ')}` : ''}`);
    console.log(`  ${report.updated.length} ${would('updated', 'to update')}${report.updated.length ? ':' : ''}`);
    for (const u of report.updated) console.log(`    ${u.name}: ${u.changes.join(', ')}`);
    console.log(`  ${report.unchanged.length} unchanged`);
    if (report.skipped.length) console.log(`  ${report.skipped.length} skipped, already in the catalogue: ${report.skipped.map((s) => s.name).join(', ')}`);
    if (report.categoriesCreated.length) console.log(`  categories ${would('created', 'to create')}: ${report.categoriesCreated.join(', ')}`);
    for (const c of report.created) if (c.note) console.log(`  note: ${c.name}: ${c.note}`);
};

const main = async () => {
    const command = process.argv[2];
    if (command !== 'export' && command !== 'import') throw new Error('Usage: productsCsv.ts export|import [options]');
    await connectDB();
    await (command === 'export' ? exportCsv() : importCsv());
};

main()
    .catch((err) => {
        console.error(err instanceof Error ? err.message : err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
