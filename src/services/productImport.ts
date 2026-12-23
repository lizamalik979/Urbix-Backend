import mongoose, { type ClientSession } from 'mongoose';
import { Product } from '../models/product.model.js';
import { Category, slugify } from '../models/category.model.js';
import { prepareNewProduct, type NewProductData } from '../controllers/product.controller.js';
import { ApiError } from '../utils/ApiError.js';
import { DEFAULT_CATEGORY_EMOJIS } from '../utils/categoryEmojis.js';
import { isTransactionUnsupportedError } from '../utils/inventory.js';
import { csvToProducts, type CsvProduct, type CsvRowError } from '../utils/productCsv.js';
import type { VariantIssue } from '../utils/productVariants.js';
import { productSearchFields } from '../utils/productSearch.js';

/**
 * CSV bulk import (POST /product/bulk-upload and scripts/seedDummyFood.ts).
 *
 * - Rows with a productId (written by the export) update that product. Each row is laid over the stored
 *   variant with the same options, so fields the CSV has no column for (dimensions, specs, highlights, order
 *   limits, …) are kept. A product that changed after the export (its version is older) is refused, so an old
 *   file can't undo stock that orders took in the meantime. Products whose data is unchanged are left alone.
 * - Rows without a productId (or with one this database doesn't have) create products; a product whose name
 *   already exists in the same category is skipped, so a file can be uploaded again safely.
 * - All or nothing: everything is validated with the same rules as POST /product/add, nothing is written
 *   unless every row is valid, and the writes run in one transaction where the server supports it.
 */

export interface ImportOptions {
    /** Validate and report, but write nothing. */
    dryRun?: boolean;
    /** Create categories the file names that don't exist yet (otherwise they are errors). */
    createCategories?: boolean;
}

type ReportItem = { name: string; category: string; rows: number[] };

export interface ImportReport {
    dryRun: boolean;
    rows: number;
    /** Products created (or, in a dry run, that would be). */
    created: (ReportItem & { variants: number; placeholderImages: boolean; id?: string; note?: string })[];
    /** Products updated, with the fields that changed. */
    updated: (ReportItem & { id: string; changes: string[] })[];
    /** Products in the file whose data already matches the catalogue. */
    unchanged: (ReportItem & { id: string })[];
    /** New products left alone because one with the same name is already in that category. */
    skipped: (ReportItem & { reason: string })[];
    categoriesCreated: string[];
    errors: CsvRowError[];
}

const MAX_CATEGORIES_CREATED = 50;

/** The fields an import sets on an existing product (everything prepareNewProduct returns except `date` and `subCategory`, which the CSV doesn't carry). */
const UPDATE_FIELDS = [
    'name', 'description', 'category', 'price', 'discount', 'bestseller', 'image', 'attributes', 'variants',
    'specifications', 'sizes', 'stock', 'sizeStock', 'variantImages', 'variantPrices'
] as const;

type StoredProduct = {
    _id: mongoose.Types.ObjectId;
    name: string;
    category: string;
    updatedAt?: Date;
    variants?: Record<string, unknown>[];
} & Record<string, unknown>;

const rowsText = (rows: number[]): string => {
    if (rows.length === 0) return 'File';
    if (rows.length === 1) return `Row ${rows[0]}`;
    const sorted = [...rows].sort((a, b) => a - b);
    const contiguous = sorted.every((r, i) => i === 0 || r === sorted[i - 1] + 1);
    return contiguous ? `Rows ${sorted[0]}-${sorted[sorted.length - 1]}` : `Rows ${sorted.join(', ')}`;
};

/** One readable line per problem, e.g. "Row 7 (basmati-rice): sellingPrice: Selling price can't be more than the MRP". */
export const formatImportError = (e: CsvRowError): string =>
    `${rowsText(e.rows)}${e.product ? ` (${e.product})` : ''}: ${e.message}`;

/**
 * JSON for comparing stored and new values: keys sorted, and empty values (null, '', [], {}) dropped, so a
 * field the stored document lacks equals one that is set to its empty default.
 */
const canonical = (value: unknown): unknown => {
    if (value instanceof Map) value = Object.fromEntries(value);
    if (value instanceof Date) return value.toISOString();
    if (value instanceof mongoose.Types.ObjectId) return String(value);
    if (Array.isArray(value)) {
        const items = value.map(canonical).filter((v) => v !== undefined);
        return items.length > 0 ? items : undefined;
    }
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value).sort()) {
            const v = canonical((value as Record<string, unknown>)[key]);
            if (v !== undefined) out[key] = v;
        }
        return Object.keys(out).length > 0 ? out : undefined;
    }
    return value === null || value === '' ? undefined : value;
};
const same = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** Identifies a variant by its option values, e.g. "Flavour=Masala|Pack Size=150 g". */
const optionKey = (pairs: [string, string][]): string =>
    pairs.map(([n, v]) => `${n.toLowerCase()}=${v.toLowerCase()}`).sort().join('|');

/**
 * Lay each CSV variant over the stored variant with the same options (or, failing that, the same SKU), so the
 * stored fields the CSV has no column for are kept. The CSV's own values always win.
 */
const mergeWithStored = (variants: Record<string, unknown>[], stored: Record<string, unknown>[]): Record<string, unknown>[] => {
    const byOptions = new Map<string, Record<string, unknown>>();
    const bySku = new Map<string, Record<string, unknown>>();
    for (const v of stored) {
        const options = (v.options as { name: string; value: string }[] | undefined) ?? [];
        byOptions.set(optionKey(options.map((o) => [o.name, o.value])), v);
        if (v.sku) bySku.set(String(v.sku).toLowerCase(), v);
    }
    return variants.map((v) => {
        const key = optionKey(Object.entries(v.optionValues as Record<string, string>));
        const match = byOptions.get(key) ?? (v.sku ? bySku.get(String(v.sku).toLowerCase()) : undefined);
        if (!match) return v;
        // Derived or replaced fields are left to the CSV and the variant validation
        const { options: _o, label: _l, position: _p, discountPercent: _d, price: _price, ...kept } = match;
        return { ...kept, ...v };
    });
};

/** Run the writes in one transaction where the server supports it (Atlas does), else one after another. */
const inTransaction = async (work: (session: ClientSession | null) => Promise<void>): Promise<void> => {
    let session: ClientSession | null = null;
    try {
        session = await mongoose.startSession();
        await session.withTransaction(() => work(session));
        return;
    } catch (err) {
        if (!isTransactionUnsupportedError(err)) throw err;
    } finally {
        if (session) await session.endSession();
    }
    await work(null);
};

export const importProductsCsv = async (text: string, { dryRun = false, createCategories = false }: ImportOptions = {}): Promise<ImportReport> => {
    const { products, errors, rowCount } = csvToProducts(text);
    const report: ImportReport = { dryRun, rows: rowCount, created: [], updated: [], unchanged: [], skipped: [], categoriesCreated: [], errors };

    // ---- Products the file updates ----
    const ids = [...new Set(products.map((p) => p.productId).filter((id): id is string => Boolean(id)))];
    // Not lean: loading applies the schema defaults to fields older documents lack (e.g. specifications),
    // so they compare equal to the defaults the import sets
    const storedList = ids.length === 0 ? [] : (await Product.find({ _id: { $in: ids } })).map((d) => d.toObject() as unknown as StoredProduct);
    const storedById = new Map(storedList.map((p) => [String(p._id), p]));
    const updating = new Set<string>();
    for (const p of products) {
        if (!p.productId) continue;
        if (updating.has(p.productId)) {
            errors.push({ rows: p.rows, product: p.handle, message: `productId ${p.productId} is on two products in this file` });
            continue;
        }
        const stored = storedById.get(p.productId);
        if (!stored) continue; // not in this database (e.g. a file exported elsewhere): created like a new product
        updating.add(p.productId);
        const storedVersion = stored.updatedAt ? new Date(stored.updatedAt).getTime() : null;
        if (p.version !== null && storedVersion !== null && storedVersion > p.version) {
            errors.push({
                rows: p.rows.slice(0, 1),
                product: p.handle,
                message: `"${stored.name}" changed after this file was exported (on ${new Date(storedVersion).toISOString()}, e.g. an order changed its stock). Export again and redo your edits to it`
            });
        }
    }
    const storedFor = (p: CsvProduct): StoredProduct | undefined => (p.productId ? storedById.get(p.productId) : undefined);

    // ---- Categories: matched by name or slug, case-insensitively; products store the canonical name ----
    const existing = await Category.find({}).select('name slug').lean<{ name: string; slug: string }[]>();
    const categoryByKey = new Map<string, string>();
    for (const c of existing) {
        categoryByKey.set(c.name.toLowerCase(), c.name);
        categoryByKey.set(c.slug, c.name);
    }
    const toCreate = new Map<string, string>(); // slug → name
    for (const p of products) {
        const raw = p.input.category.trim();
        if (!raw) continue; // reported by the product validation ("category is required")
        const known = categoryByKey.get(raw.toLowerCase()) ?? categoryByKey.get(slugify(raw));
        if (known) {
            p.input.category = known;
        } else if (createCategories && slugify(raw)) {
            const slug = slugify(raw);
            if (!toCreate.has(slug)) toCreate.set(slug, raw);
            p.input.category = toCreate.get(slug)!;
        } else {
            errors.push({
                rows: p.rows.slice(0, 1),
                product: p.handle,
                message: `Unknown category "${raw}". Create it first, or import with createCategories=true`
            });
        }
    }
    if (toCreate.size > MAX_CATEGORIES_CREATED) {
        errors.push({ rows: [], product: '', message: `The file would create ${toCreate.size} categories (max ${MAX_CATEGORIES_CREATED}); check the category column` });
    }

    // ---- Names already in the catalogue (same name and category, case-insensitive) ----
    const nameKey = (name: string, category: string) => `${name.toLowerCase()}\u0000${category.toLowerCase()}`;
    const names = [...new Set(products.map((p) => p.input.name).filter(Boolean))];
    const already = names.length === 0 ? [] : await Product.find({ name: { $in: names } })
        .collation({ locale: 'en', strength: 2 })
        .select('name category')
        .lean<{ _id: mongoose.Types.ObjectId; name: string; category: string }[]>();
    const takenBy = new Map(already.map((p) => [nameKey(p.name, String(p.category)), String(p._id)]));

    // ---- SKUs must also be unique between the products of the file (the controller checks the catalogue) ----
    const skuOwner = new Map<string, string>();
    for (const p of products) {
        p.input.variants.forEach((v, i) => {
            const sku = String(v.sku || '').trim().toLowerCase();
            if (!sku) return;
            const owner = skuOwner.get(sku);
            if (owner && owner !== p.handle) {
                errors.push({ rows: [p.rows[i]], product: p.handle, message: `SKU "${v.sku}" is also used by ${owner} in this file` });
            }
            skuOwner.set(sku, p.handle);
        });
    }

    // ---- Validate each product exactly like POST /product/add ----
    const seenInFile = new Set<string>();
    const creates: { data: NewProductData; source: CsvProduct }[] = [];
    const updates: { data: NewProductData; source: CsvProduct; stored: StoredProduct; changes: string[] }[] = [];
    for (const p of products) {
        const stored = storedFor(p);
        const key = nameKey(p.input.name, p.input.category);
        const owner = takenBy.get(key);
        if (!stored && owner) {
            report.skipped.push({ name: p.input.name, category: p.input.category, rows: p.rows, reason: 'Already in the catalogue' });
            continue;
        }
        if (stored && owner && owner !== String(stored._id)) {
            errors.push({ rows: p.rows.slice(0, 1), product: p.handle, message: `Another product is already called "${p.input.name}" in ${p.input.category}` });
            continue;
        }
        if (seenInFile.has(key)) {
            errors.push({ rows: p.rows, product: p.handle, message: `Another product in this file has the same name in ${p.input.category}; give them the same handle to make them one product, or rename one` });
            continue;
        }
        seenInFile.add(key);

        const input = stored ? { ...p.input, variants: mergeWithStored(p.input.variants, stored.variants ?? []) } : p.input;
        try {
            const data = await prepareNewProduct(input, { excludeProductId: stored?._id ?? null });
            if (stored) {
                const changes = UPDATE_FIELDS.filter((f) => !same(data[f], stored[f]));
                updates.push({ data, source: p, stored, changes });
            } else {
                creates.push({ data, source: p });
            }
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            const issues = (err.errors as VariantIssue[]).filter((i) => i && typeof i === 'object' && 'index' in i);
            if (issues.length === 0) {
                errors.push({ rows: p.rows.slice(0, 1), product: p.handle, message: err.message });
            } else {
                for (const issue of issues) {
                    const field = issue.field.replace(/^optionValues\.?/, 'option ').replace(/^imageIds$/, 'variantImages').trim();
                    errors.push({
                        rows: issue.index >= 0 && p.rows[issue.index] ? [p.rows[issue.index]] : p.rows,
                        product: p.handle,
                        message: `${field}: ${issue.message}`
                    });
                }
            }
        }
    }

    if (errors.length > 0) return report;

    const changed = updates.filter((u) => u.changes.length > 0);
    const usedCategories = new Set([...creates, ...changed].map((x) => x.data.category));
    const newCategories = [...toCreate].filter(([, name]) => usedCategories.has(name));
    report.categoriesCreated = newCategories.map(([, name]) => name);
    report.created = creates.map(({ data, source }) => ({
        name: data.name,
        category: data.category,
        rows: source.rows,
        variants: data.variants.length,
        placeholderImages: source.placeholderImages,
        ...(source.productId ? { note: `productId ${source.productId} isn't in this database, so it is created as a new product` } : {})
    }));
    report.updated = changed.map(({ data, source, stored, changes }) => ({
        name: data.name, category: data.category, rows: source.rows, id: String(stored._id), changes: [...changes]
    }));
    report.unchanged = updates.filter((u) => u.changes.length === 0).map(({ data, source, stored }) => ({
        name: data.name, category: data.category, rows: source.rows, id: String(stored._id)
    }));
    if (dryRun || (creates.length === 0 && changed.length === 0)) return report;

    await inTransaction(async (session) => {
        const opts = session ? { session } : {};
        if (newCategories.length > 0) {
            await Category.insertMany(newCategories.map(([slug, name]) => ({
                name,
                slug,
                emoji: (DEFAULT_CATEGORY_EMOJIS as Record<string, string>)[slug] ?? ''
            })), opts);
        }
        if (creates.length > 0) {
            const docs = await Product.insertMany(creates.map((c) => c.data), opts);
            docs.forEach((doc, i) => { report.created[i].id = String(doc._id); });
        }
        for (const { data, stored } of changed) {
            const set: Record<string, unknown> = Object.fromEntries(UPDATE_FIELDS.map((f) => [f, data[f]]));
            // The CSV has no sub-category column: keep the product's one unless it moved to another category
            if (data.category !== stored.category) set.subCategory = '';
            // updateOne skips the model's validate hook, which keeps the catalogue search fields current
            set.search = productSearchFields(data.name, data.variants);
            // Only if nobody changed it since it was read above (an order, another admin)
            const result = await Product.updateOne({ _id: stored._id, updatedAt: stored.updatedAt }, { $set: set }, opts);
            if (result.matchedCount === 0) {
                throw new ApiError(409, `"${stored.name}" changed while the import was running; nothing was imported${session ? '' : ' after it'}. Export again and retry`);
            }
        }
    });
    return report;
};
