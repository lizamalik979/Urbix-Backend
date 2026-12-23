import type { RequestHandler } from 'express';
import multer from 'multer';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { templateCsv, productsToCsv, type ExportableProduct } from '../utils/productCsv.js';
import { Product } from '../models/product.model.js';
import { importProductsCsv, formatImportError } from '../services/productImport.js';

const MAX_CSV_BYTES = 2 * 1024 * 1024;

const csvMulter = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_CSV_BYTES, files: 1, fields: 5 }
}).single('file');

/** multer for one CSV in the "file" field, with CSV-specific messages (the shared ones talk about images). */
export const csvUpload: RequestHandler = (req, res, next) => {
    csvMulter(req, res, (err: unknown) => {
        if (!err) return next();
        if (err instanceof multer.MulterError) {
            const messages: Record<string, string> = {
                LIMIT_FILE_SIZE: 'The CSV file must be 2 MB or smaller; split it into several files',
                LIMIT_FILE_COUNT: 'Upload one CSV file at a time',
                LIMIT_UNEXPECTED_FILE: 'Send the CSV file in the "file" field'
            };
            return next(new ApiError(400, messages[err.code] ?? err.message));
        }
        next(err);
    });
};

const flag = (value: unknown): boolean => typeof value === 'string' && ['true', '1', 'yes'].includes(value.trim().toLowerCase());

/**
 * POST /api/v1/product/bulk-upload  (admin, multipart/form-data: "file" = the CSV)
 * Options, as query parameters or form fields: dryRun=true (validate only), createCategories=true.
 * Rows with a productId (from the export) update that product; the others create products.
 * 200 → ImportReport. 400 → nothing was imported; `errors` lists every problem by spreadsheet row.
 */
export const bulkUploadProducts = asyncHandler(async (req, res) => {
    const file = req.file;
    if (!file || file.size === 0) throw new ApiError(400, 'Attach a CSV file in the "file" field');
    if (!/\.csv$/i.test(file.originalname || '') && !/csv|text\/plain|excel/i.test(file.mimetype || '')) {
        throw new ApiError(400, 'Upload a .csv file (in Excel: File → Save As → CSV UTF-8)');
    }
    const text = file.buffer.toString('utf8');
    if (text.includes('\u0000')) throw new ApiError(400, 'That file is not a CSV text file (save it as CSV UTF-8, not .xlsx)');

    const options = { ...(req.query as Record<string, unknown>), ...((req.body || {}) as Record<string, unknown>) };
    const report = await importProductsCsv(text, { dryRun: flag(options.dryRun), createCategories: flag(options.createCategories) });

    if (report.errors.length > 0) {
        const count = report.errors.length;
        throw new ApiError(
            400,
            `${count} problem${count === 1 ? '' : 's'} found; nothing was imported. ${formatImportError(report.errors[0])}${count > 1 ? ' …' : ''}`,
            report.errors.map((e) => ({ ...e, text: formatImportError(e) }))
        );
    }

    const n = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;
    const parts = [
        `${n(report.created.length, 'product')} ${report.dryRun ? 'to create' : 'created'}`,
        `${report.updated.length} ${report.dryRun ? 'to update' : 'updated'}`
    ];
    if (report.unchanged.length > 0) parts.push(`${report.unchanged.length} unchanged`);
    if (report.skipped.length > 0) parts.push(`${report.skipped.length} skipped (already in the catalogue)`);
    res.status(200).json(new ApiResponse(200, report, `${report.dryRun ? 'Dry run: ' : ''}${parts.join(', ')}`));
});

/** GET /api/v1/product/bulk-template  (admin) → the CSV template with example rows. */
export const downloadBulkTemplate = asyncHandler(async (req, res) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="product-import-template.csv"');
    res.status(200).send(templateCsv());
});

/**
 * GET /api/v1/product/bulk-export  (admin; optional ?category=Drinks,Fats %26 Oils)
 * → every product as a CSV in the upload format, with productId and version, to edit and upload again.
 * Headers: X-Export-Count (products in the file), X-Export-Skipped (products the CSV can't describe: the old
 * per-size fields without variants, or more than 3 options).
 */
export const exportProductsCsv = asyncHandler(async (req, res) => {
    const raw = typeof req.query.category === 'string' ? req.query.category : '';
    const categories = raw.split(',').map((c) => c.trim()).filter(Boolean).slice(0, 50);
    const filter = categories.length > 0 ? { category: { $in: categories } } : {};
    const products = await Product.find(filter)
        .sort({ category: 1, name: 1, _id: 1 })
        .collation({ locale: 'en', strength: 2 })
        .lean<ExportableProduct[]>();
    const { csv, exported, skipped } = productsToCsv(products);
    if (skipped.length > 0) console.warn(`[export] not exported (no CSV form): ${skipped.join(', ')}`);

    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="products-${day}.csv"`);
    res.setHeader('X-Export-Count', String(exported));
    res.setHeader('X-Export-Skipped', String(skipped.length));
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Count, X-Export-Skipped');
    res.status(200).send(csv);
});
