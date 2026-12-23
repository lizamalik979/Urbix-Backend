import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { newId } from '../db/ids.js';
import { affectedRows, withTransaction } from '../db/tx.js';
import { products, productSearchTerms, type NewProductRow, type ProductRow } from '../db/schema/products.js';
import { categories } from '../db/schema/catalog.js';
import { derivedProductColumns, productSearchTermRows, saveProductSearchTerms } from '../db/productDerived.js';
import { slugify } from '../domain/categories.js';
import { prepareNewProduct, type NewProductData } from '../controllers/product.controller.js';
import { ApiError } from '../utils/ApiError.js';
import { DEFAULT_CATEGORY_EMOJIS } from '../utils/categoryEmojis.js';
import { csvToProducts, type CsvProduct, type CsvRowError, type ExportableProduct } from '../utils/productCsv.js';
import type { VariantIssue } from '../utils/productVariants.js';
import { clearProductListCache } from '../services/productListCache.js';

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
 *   unless every row is valid, and the writes run in one transaction.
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

/** The stored columns an import compares and updates (UPDATE_FIELDS), plus what identifies the version. */
const storedColumns = {
    _id: products._id,
    name: products.name,
    description: products.description,
    category: products.category,
    price: products.price,
    discount: products.discount,
    bestseller: products.bestseller,
    image: products.image,
    attributes: products.attributes,
    variants: products.variants,
    specifications: products.specifications,
    sizes: products.sizes,
    stock: products.stock,
    sizeStock: products.sizeStock,
    variantImages: products.variantImages,
    variantPrices: products.variantPrices,
    updatedAt: products.updatedAt
};

type StoredProduct = Pick<ProductRow, keyof typeof storedColumns>;

/** Rows per multi-row INSERT (keeps each statement well under max_allowed_packet). */
const INSERT_CHUNK = 100;
const chunks = <T>(items: T[], size: number): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
};

/**
 * The stored products the export reads, sorted by category, name and id (case-insensitively, as the table
 * collation compares). `categoryNames` limits it to those categories (matched case-insensitively).
 * Shared by GET /product/bulk-export and scripts/productsCsv.ts.
 */
export const loadExportableProducts = async (categoryNames: string[] = []): Promise<ExportableProduct[]> => {
    const query = db
        .select({
            _id: products._id,
            name: products.name,
            category: products.category,
            description: products.description,
            price: products.price,
            stock: products.stock,
            discount: products.discount,
            bestseller: products.bestseller,
            image: products.image,
            sizes: products.sizes,
            attributes: products.attributes,
            variants: products.variants,
            specifications: products.specifications,
            updatedAt: products.updatedAt
        })
        .from(products)
        .where(categoryNames.length > 0 ? inArray(products.category, categoryNames) : undefined)
        .orderBy(asc(products.category), asc(products.name), asc(products._id));
    return (await query) as unknown as ExportableProduct[];
};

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
    if (value instanceof Date) return value.toISOString();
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

export const importProductsCsv = async (text: string, { dryRun = false, createCategories = false }: ImportOptions = {}): Promise<ImportReport> => {
    const { products: rows, errors, rowCount } = csvToProducts(text);
    const report: ImportReport = { dryRun, rows: rowCount, created: [], updated: [], unchanged: [], skipped: [], categoriesCreated: [], errors };

    // ---- Products the file updates ----
    // Ids are stored in lowercase; the CSV check accepts either case
    for (const p of rows) if (p.productId) p.productId = p.productId.toLowerCase();
    const ids = [...new Set(rows.map((p) => p.productId).filter((id): id is string => Boolean(id)))];
    const storedList: StoredProduct[] = ids.length === 0 ? [] : await db.select(storedColumns).from(products).where(inArray(products._id, ids));
    const storedById = new Map(storedList.map((p) => [p._id, p]));
    const updating = new Set<string>();
    for (const p of rows) {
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
    const existing = await db.select({ name: categories.name, slug: categories.slug }).from(categories);
    const categoryByKey = new Map<string, string>();
    for (const c of existing) {
        categoryByKey.set(c.name.toLowerCase(), c.name);
        categoryByKey.set(c.slug, c.name);
    }
    const toCreate = new Map<string, string>(); // slug → name
    for (const p of rows) {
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
    const names = [...new Set(rows.map((p) => p.input.name).filter(Boolean))];
    // The name column compares case-insensitively; nameKey keeps only the exact case-insensitive matches
    const already = names.length === 0 ? [] : await db
        .select({ _id: products._id, name: products.name, category: products.category })
        .from(products)
        .where(inArray(products.name, names))
        .orderBy(asc(products._id));
    const takenBy = new Map(already.map((p) => [nameKey(p.name, p.category), p._id]));

    // ---- SKUs must also be unique between the products of the file (the controller checks the catalogue) ----
    const skuOwner = new Map<string, string>();
    for (const p of rows) {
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
    for (const p of rows) {
        const stored = storedFor(p);
        const key = nameKey(p.input.name, p.input.category);
        const owner = takenBy.get(key);
        if (!stored && owner) {
            report.skipped.push({ name: p.input.name, category: p.input.category, rows: p.rows, reason: 'Already in the catalogue' });
            continue;
        }
        if (stored && owner && owner !== stored._id) {
            errors.push({ rows: p.rows.slice(0, 1), product: p.handle, message: `Another product is already called "${p.input.name}" in ${p.input.category}` });
            continue;
        }
        if (seenInFile.has(key)) {
            errors.push({ rows: p.rows, product: p.handle, message: `Another product in this file has the same name in ${p.input.category}; give them the same handle to make them one product, or rename one` });
            continue;
        }
        seenInFile.add(key);

        const input = stored
            ? { ...p.input, variants: mergeWithStored(p.input.variants, (stored.variants ?? []) as unknown as Record<string, unknown>[]) }
            : p.input;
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
        name: data.name, category: data.category, rows: source.rows, id: stored._id, changes: [...changes]
    }));
    report.unchanged = updates.filter((u) => u.changes.length === 0).map(({ data, source, stored }) => ({
        name: data.name, category: data.category, rows: source.rows, id: stored._id
    }));
    if (dryRun || (creates.length === 0 && changed.length === 0)) return report;

    // All or nothing. withTransaction may run this again from the start (deadlock), so it only touches the
    // database and sets the report's ids each time
    await withTransaction(async (tx) => {
        clearProductListCache();
        if (newCategories.length > 0) {
            await tx.insert(categories).values(newCategories.map(([slug, name]) => ({
                _id: newId(),
                name,
                slug,
                emoji: (DEFAULT_CATEGORY_EMOJIS as Record<string, string>)[slug] ?? ''
            })));
        }
        if (creates.length > 0) {
            const created = creates.map((c) => ({ _id: newId(), data: c.data }));
            for (const part of chunks(created, INSERT_CHUNK)) {
                await tx.insert(products).values(part.map(({ _id, data }) => ({
                    ...(data as unknown as NewProductRow),
                    _id,
                    ...derivedProductColumns(data.name, data.variants)
                })));
                const terms = part.flatMap(({ _id, data }) => productSearchTermRows(_id, data.name, data.variants));
                for (const termPart of chunks(terms, INSERT_CHUNK * 10)) await tx.insert(productSearchTerms).values(termPart);
            }
            created.forEach(({ _id }, i) => { report.created[i].id = _id; });
        }
        for (const { data, stored } of changed) {
            const set: Partial<NewProductRow> = Object.fromEntries(UPDATE_FIELDS.map((f) => [f, data[f]]));
            // The CSV has no sub-category column: keep the product's one unless it moved to another category
            if (data.category !== stored.category) set.subCategory = '';
            // Only if nobody changed it since it was read above (an order, another admin); updatedAt is set anew
            const result = await tx
                .update(products)
                .set({ ...set, ...derivedProductColumns(data.name, data.variants) })
                .where(and(eq(products._id, stored._id), eq(products.updatedAt, stored.updatedAt)));
            if (affectedRows(result) === 0) {
                throw new ApiError(409, `"${stored.name}" changed while the import was running; nothing was imported. Export again and retry`);
            }
            await saveProductSearchTerms(tx, stored._id, data.name, data.variants);
        }
    });
    return report;
};
