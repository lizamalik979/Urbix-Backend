/**
 * Load the dummy food catalogue (samples/dummy-food-products.csv) through the same CSV import the admin's
 * bulk upload uses, creating any missing categories. Products get placeholder images until real photos are
 * uploaded. Every dummy SKU starts with "DMY-", which is how --remove finds them again.
 *
 *   npm run seed:dummy-food                         # import (products already present are skipped)
 *   npm run seed:dummy-food -- --dry-run            # validate only, write nothing
 *   npm run seed:dummy-food -- --file=my-products.csv
 *   npm run seed:dummy-food -- --file=samples/generated  # every .csv in a folder, in name order (see catalog:generate)
 *   npm run seed:dummy-food -- --remove             # delete the dummy products again (categories are kept)
 */
import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import { connectDB } from '../db/MongoDB.js';
import { Product } from '../models/product.model.js';
import { importProductsCsv, formatImportError } from '../services/productImport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = path.resolve(__dirname, '../../samples/dummy-food-products.csv');
const DUMMY_SKU = /^DMY-/;

const arg = (name: string): string | undefined => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : undefined;
};
const has = (name: string): boolean => process.argv.includes(`--${name}`);

/** Products whose every variant has a DMY- SKU (a real product that reuses one dummy SKU is left alone). */
const removeDummies = async (dryRun: boolean) => {
    const candidates = await Product.find({ 'variants.sku': DUMMY_SKU }).select('name variants.sku').lean<{ _id: unknown; name: string; variants: { sku?: string }[] }[]>();
    const dummies = candidates.filter((p) => p.variants.length > 0 && p.variants.every((v) => DUMMY_SKU.test(v.sku || '')));
    if (!dryRun && dummies.length > 0) await Product.deleteMany({ _id: { $in: dummies.map((p) => p._id) } });
    console.log(`${dryRun ? 'Would delete' : 'Deleted'} ${dummies.length} dummy product${dummies.length === 1 ? '' : 's'}`);
};

const importFile = async (file: string, dryRun: boolean): Promise<boolean> => {
    const report = await importProductsCsv(await fs.readFile(file, 'utf8'), { dryRun, createCategories: true });

    if (report.errors.length > 0) {
        console.error(`${report.errors.length} problem(s) in ${path.basename(file)}; nothing from it was imported:`);
        for (const e of report.errors) console.error(`  ${formatImportError(e)}`);
        process.exitCode = 1;
        return false;
    }
    const verb = dryRun ? 'Would import' : 'Imported';
    const placeholders = report.created.filter((p) => p.placeholderImages).length;
    console.log(`${verb} ${report.created.length} products (${report.created.reduce((n, p) => n + p.variants, 0)} variants) from ${report.rows} rows`);
    if (report.categoriesCreated.length) console.log(`${dryRun ? 'Would create' : 'Created'} categories: ${report.categoriesCreated.join(', ')}`);
    if (report.updated.length) console.log(`${dryRun ? 'Would update' : 'Updated'} ${report.updated.length}: ${report.updated.map((u) => `${u.name} (${u.changes.join(', ')})`).join('; ')}`);
    if (report.skipped.length) {
        const names = report.skipped.slice(0, 10).map((s) => s.name).join(', ');
        console.log(`Skipped ${report.skipped.length} already in the catalogue: ${names}${report.skipped.length > 10 ? ', …' : ''}`);
    }
    if (placeholders) console.log(`${placeholders} products use placeholder images (https://placehold.co/...); replace them from the admin panel`);
    return true;
};

const main = async () => {
    const dryRun = has('dry-run');
    await connectDB();

    if (has('remove')) {
        await removeDummies(dryRun);
        return;
    }

    const target = path.resolve(arg('file') ?? DEFAULT_FILE);
    const files = (await fs.stat(target)).isDirectory()
        ? (await fs.readdir(target)).filter((f) => f.toLowerCase().endsWith('.csv')).sort().map((f) => path.join(target, f))
        : [target];
    if (files.length === 0) throw new Error(`No .csv files in ${target}`);

    // Each file is imported on its own (all or nothing per file); stop at the first one with problems
    const started = Date.now();
    for (const file of files) {
        if (files.length > 1) console.log(`\n${path.basename(file)}`);
        if (!(await importFile(file, dryRun))) return;
    }
    if (files.length > 1) console.log(`\nDone: ${files.length} files in ${((Date.now() - started) / 1000).toFixed(1)} s`);
};

main()
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
