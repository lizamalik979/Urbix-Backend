import { eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { newId } from '../db/ids.js';
import { withTransaction } from '../db/tx.js';
import { siteContent } from '../db/schema/catalog.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/** Content blocks the admin panel can edit. Each has a validator for its fields. */
const PRODUCT_LISTING = 'product-listing';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

// Optional text: '' when absent, 400 when not text or too long
const text = (value: unknown, field: string, max: number, required = false): string => {
    if (value === undefined || value === null || value === '') {
        if (required) throw new ApiError(400, `${field} is required`);
        return '';
    }
    if (typeof value !== 'string' && typeof value !== 'number') {
        throw new ApiError(400, `${field} must be text`);
    }
    const out = String(value).trim();
    if (required && !out) throw new ApiError(400, `${field} is required`);
    if (out.length > max) throw new ApiError(400, `${field} must be at most ${max} characters`);
    return out;
};

// Multi-line text: keeps paragraph breaks, normalizes line endings and drops runs of blank lines
const longText = (value: unknown, field: string, max: number): string =>
    text(value, field, max)
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n');

// Image addresses are web links only (uploads come back from /upload/images as https URLs)
const imageUrl = (value: unknown, field: string, required = false): string => {
    const url = text(value, field, 1000, required);
    if (url && !/^https?:\/\//i.test(url)) throw new ApiError(400, `${field} must be an http(s) URL`);
    return url;
};

// Links are site paths ("/products?category=Tea") or web links; never javascript:, data: etc.
const href = (value: unknown, field: string): string => {
    const out = text(value, field, 500, true);
    if (!/^\/(?!\/)/.test(out) && !/^https?:\/\//i.test(out)) {
        throw new ApiError(400, `${field} must be a site path starting with / or an http(s) URL`);
    }
    return out;
};

/**
 * Product listing page ("All Products"):
 *   banner?: { eyebrow?, title, description?, image? } | null   description may hold paragraphs separated by a blank line
 *   allProductsImage?: string                                    thumbnail for the "All Products" category pill
 *   promos?: [{ id?, title, image, ctaLabel?, href }]            sidebar offer cards, at most 4
 * Only the fields sent are replaced; the rest are kept.
 */
const validateProductListing = (body: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};

    if ('banner' in body) {
        if (body.banner === null) {
            out.banner = null;
        } else if (!isRecord(body.banner)) {
            throw new ApiError(400, 'banner must be an object');
        } else {
            const b = body.banner;
            out.banner = {
                eyebrow: text(b.eyebrow, 'banner.eyebrow', 60),
                title: text(b.title, 'banner.title', 120, true),
                description: longText(b.description, 'banner.description', 2000),
                image: imageUrl(b.image, 'banner.image')
            };
        }
    }

    if ('allProductsImage' in body) {
        out.allProductsImage = imageUrl(body.allProductsImage, 'allProductsImage');
    }

    if ('promos' in body) {
        if (!Array.isArray(body.promos)) throw new ApiError(400, 'promos must be a list');
        if (body.promos.length > 4) throw new ApiError(400, 'promos can hold at most 4 cards');
        out.promos = body.promos.map((raw, i) => {
            if (!isRecord(raw)) throw new ApiError(400, `promos[${i}] must be an object`);
            return {
                id: text(raw.id, `promos[${i}].id`, 40) || String(i + 1),
                title: text(raw.title, `promos[${i}].title`, 120, true),
                image: imageUrl(raw.image, `promos[${i}].image`, true),
                ctaLabel: text(raw.ctaLabel, `promos[${i}].ctaLabel`, 40),
                href: href(raw.href, `promos[${i}].href`)
            };
        });
    }

    if (Object.keys(out).length === 0) {
        throw new ApiError(400, 'Send at least one of banner, allProductsImage or promos');
    }
    return out;
};

const VALIDATORS: Record<string, (body: Record<string, unknown>) => Record<string, unknown>> = {
    [PRODUCT_LISTING]: validateProductListing
};

/**
 * Public Read: a content block
 * GET /api/v1/content/:key
 * 404 when the block has not been set up yet; the storefront then leaves those parts out.
 */
export const getContent = asyncHandler(async (req, res) => {
    const key = String(req.params.key).toLowerCase();
    const [row] = await db.select({ data: siteContent.data }).from(siteContent).where(eq(siteContent.key, key)).limit(1);
    if (!row) throw new ApiError(404, 'Content not found');

    res.status(200).json(new ApiResponse(200, row.data ?? {}, 'Content fetched successfully'));
});

/**
 * Admin ONLY: update a content block
 * PUT /api/v1/content/:key
 */
export const updateContent = asyncHandler(async (req, res) => {
    const key = String(req.params.key).toLowerCase();
    const validate = VALIDATORS[key];
    if (!validate) throw new ApiError(404, `Unknown content block '${key}'`);
    if (!isRecord(req.body)) throw new ApiError(400, 'Request body must be an object');

    const fields = validate(req.body);

    // Only the fields sent are replaced (JSON_SET per field, as $set on data.<field> did), in one statement that
    // also creates the block the first time. Field names come from the validator, never from the client.
    const assignments: SQL[] = [];
    for (const [field, value] of Object.entries(fields)) {
        if (!/^[A-Za-z][A-Za-z0-9]*$/.test(field)) throw new Error(`Unexpected content field '${field}'`);
        assignments.push(sql.raw(`'$.${field}'`), sql`JSON_EXTRACT(${JSON.stringify(value)}, '$')`);
    }
    const now = new Date();

    const data = await withTransaction(async (tx) => {
        await tx
            .insert(siteContent)
            .values({ _id: newId(), key, data: fields, createdAt: now, updatedAt: now })
            .onDuplicateKeyUpdate({
                set: {
                    data: sql`JSON_SET(COALESCE(${siteContent.data}, '{}'), ${sql.join(assignments, sql`, `)})`,
                    updatedAt: now
                }
            });
        const [row] = await tx.select({ data: siteContent.data }).from(siteContent).where(eq(siteContent.key, key)).limit(1);
        return row?.data;
    });

    res.status(200).json(new ApiResponse(200, data ?? {}, 'Content saved'));
});
