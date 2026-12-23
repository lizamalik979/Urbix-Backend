/**
 * Copy area "catalog": categories (+ sub-categories), reviews, site content, newsletter subscribers.
 * See framework.ts for the rules. Transforms are pure functions exported for tests (test/copyCatalog.test.ts, test/db/copyCatalog.test.ts).
 *
 *   categories             ← categories            (name, slug, description, image, emoji, timestamps)
 *   sub_categories         ← categories.subCategories[i] (own _id, category_id = parent _id, position = i)
 *   reviews                ← reviews               (every field; approvalToken is a case-sensitive hash)
 *   site_content           ← sitecontents          (key → content_key, data → JSON via plainJson)
 *   newsletter_subscribers ← newslettersubscribers (email, source, timestamps)
 *
 * Clean-ups ('fixed'): missing timestamps (fields.ts timestampsOf), a missing slug generated the way the
 * category model's pre-validate hook would, a missing review status / isApproved derived from the other one the
 * way the app does, a missing site-content `data` stored as {} (the model default), '' approvalToken → NULL.
 * Reviews whose status and isApproved disagree are kept as stored; verify() counts them on both sides.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { CopyArea, IssueLog, SourceDocument, VerifyContext, Check } from './framework.js';
import { dateOf, fits, idOf, nullableText, numberOf, placeOf, requiredIdOf, timestampsOf, plainJson, type Place } from './fields.js';
import { categories, subCategories, reviews, siteContent, newsletterSubscribers, REVIEW_STATUSES } from '../schema/catalog.js';

type CategoryInsert = typeof categories.$inferInsert;
type SubCategoryInsert = typeof subCategories.$inferInsert;
type ReviewInsert = typeof reviews.$inferInsert;
type SiteContentInsert = typeof siteContent.$inferInsert;
type NewsletterInsert = typeof newsletterSubscribers.$inferInsert;
type ReviewStatus = (typeof REVIEW_STATUSES)[number];

const T = {
    categories: 'categories',
    subCategories: 'sub_categories',
    reviews: 'reviews',
    siteContent: 'site_content',
    newsletter: 'newsletter_subscribers',
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Local field helpers (stricter than textOf: an object or array where text belongs is reported, not turned into '')

/** The category model's slugify (src/models/category.model.ts), repeated so the copy doesn't load Mongoose models. */
export const slugify = (text = ''): string =>
    text
        .toString()
        .toLowerCase()
        .trim()
        .replace(/[^\w\s-]/g, '')
        .replace(/[\s_-]+/g, '-')
        .replace(/^-+|-+$/g, '');

const absent = (value: unknown): boolean => value === undefined || value === null;

/** Text as stored. Absent → `fallback`; a non-text value (object, array, date) is reported. */
const textField = (place: Place, field: string, value: unknown, max: number, fallback = ''): string => {
    if (absent(value)) return fallback;
    if (typeof value === 'string') return fits(place, field, value, max);
    if (typeof value === 'number' || typeof value === 'boolean') return fits(place, field, String(value), max);
    place.issues.add('error', place.table, place.at, `${field}: expected text, found ${describe(value)}`);
    return fallback;
};

/** Required text: absent or '' is reported. */
const requiredText = (place: Place, field: string, value: unknown, max: number): string => {
    if (absent(value) || value === '') {
        place.issues.add('error', place.table, place.at, `${field} is missing`);
        return '';
    }
    return textField(place, field, value, max);
};

/** A TEXT column holds 65,535 bytes. */
const TEXT_BYTES = 65_535;
const longText = (place: Place, field: string, value: string): string => {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > TEXT_BYTES) place.issues.add('error', place.table, place.at, `${field} is ${bytes} bytes, the column holds ${TEXT_BYTES}`);
    return value;
};

/** A boolean as stored; absent → fallback; anything else is reported. */
const boolField = (place: Place, field: string, value: unknown, fallback: boolean): boolean => {
    if (absent(value)) return fallback;
    if (typeof value === 'boolean') return value;
    place.issues.add('error', place.table, place.at, `${field}: expected true/false, found ${describe(value)}`);
    return fallback;
};

const describe = (value: unknown): string => {
    if (Array.isArray(value)) return 'a list';
    if (value instanceof Date) return 'a date';
    const bson = (value as { _bsontype?: string } | null)?._bsontype;
    if (bson) return `a ${bson}`;
    return typeof value === 'object' ? 'an object' : `${typeof value} ${JSON.stringify(String(value))}`;
};

/** A slug as stored; a missing one is generated from the name, like the category model's pre-validate hook. */
const slugField = (place: Place, value: unknown, name: string): string => {
    if (absent(value) || value === '') {
        const generated = slugify(name);
        if (!generated) {
            place.issues.add('error', place.table, place.at, 'slug is missing and cannot be generated from the name');
            return '';
        }
        place.issues.add('fixed', place.table, place.at, 'slug missing: generated from the name (as the model does on save)');
        return fits(place, 'slug', generated, 150);
    }
    return textField(place, 'slug', value, 150);
};

/** The key a case-insensitive (utf8mb4_unicode_520_ci, PAD SPACE) unique index compares. Close enough to catch clashes. */
const ciKey = (value: string): string => value.normalize('NFC').toLowerCase().trimEnd();

/** Reports a second document with the same unique value (the unique index would reject it). */
export class UniqueKeys {
    private readonly seen = new Map<string, string>();

    constructor(private readonly label: string) {}

    /** False (and an error) when `key` was already taken by another document. Blank keys aren't tracked. */
    claim(place: Place, key: string): boolean {
        if (key === '') return true;
        const first = this.seen.get(key);
        if (first !== undefined) {
            place.issues.add('error', place.table, place.at, `duplicate ${this.label}: already used by ${first}`);
            return false;
        }
        this.seen.set(key, place.at);
        return true;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Transforms: one document → rows

export interface CategoryRows {
    category: CategoryInsert;
    subCategories: SubCategoryInsert[];
}

/** A category document → its row and its sub-category rows (in list order). */
export const categoryRows = (doc: SourceDocument, issues: IssueLog): CategoryRows => {
    const place = placeOf(issues, T.categories, doc);
    const _id = requiredIdOf(place, '_id', doc._id);
    const name = requiredText(place, 'name', doc.name, 100);
    const category: CategoryInsert = {
        _id,
        name,
        slug: slugField(place, doc.slug, name),
        description: textField(place, 'description', doc.description, 500),
        image: textField(place, 'image', doc.image, 1024),
        emoji: textField(place, 'emoji', doc.emoji, 32),
        ...timestampsOf(place, doc),
    };

    const subs: SubCategoryInsert[] = [];
    const list = doc.subCategories;
    if (!absent(list) && !Array.isArray(list)) {
        issues.add('error', T.subCategories, place.at, `subCategories: expected a list, found ${describe(list)}`);
    } else if (Array.isArray(list)) {
        list.forEach((raw, position) => {
            const subPlace = placeOf(issues, T.subCategories, doc, `subCategories[${position}]`);
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
                issues.add('error', T.subCategories, subPlace.at, `expected a sub-category object, found ${describe(raw)}`);
                return;
            }
            subs.push(subCategoryRow(raw as SourceDocument, _id, position, subPlace));
        });
    }
    return { category, subCategories: subs };
};

/** One embedded sub-category. Timestamps stay NULL when the sub-document has none (the column allows it). */
export const subCategoryRow = (sub: SourceDocument, categoryId: string, position: number, place: Place): SubCategoryInsert => {
    const name = requiredText(place, 'name', sub.name, 100);
    return {
        _id: requiredIdOf(place, '_id', sub._id),
        categoryId,
        position,
        name,
        slug: slugField(place, sub.slug, name),
        description: textField(place, 'description', sub.description, 500),
        image: textField(place, 'image', sub.image, 1024),
        emoji: textField(place, 'emoji', sub.emoji, 32),
        // null, not undefined: the column's default would otherwise stamp the copy time
        createdAt: dateOf(place, 'createdAt', sub.createdAt),
        updatedAt: dateOf(place, 'updatedAt', sub.updatedAt),
    };
};

const isStatus = (value: unknown): value is ReviewStatus => typeof value === 'string' && (REVIEW_STATUSES as readonly string[]).includes(value);

/**
 * status and isApproved as the row will hold them. Stored values are kept as they are (even when they
 * disagree). A missing one is derived from the other, as the app does: the admin panel sets
 * isApproved = (status === 'approved'), and every approved-review query matches `status: 'approved' OR isApproved`.
 * Both missing → the model defaults ('pending', false).
 */
export const reviewStatusOf = (doc: SourceDocument, place?: Place): { status: ReviewStatus; isApproved: boolean } => {
    const fix = (message: string) => place?.issues.add('fixed', place.table, place.at, message);
    const statusMissing = absent(doc.status) || doc.status === '';
    const approvedMissing = absent(doc.isApproved);
    let isApproved = place ? boolField(place, 'isApproved', doc.isApproved, false) : doc.isApproved === true;

    let status: ReviewStatus;
    if (statusMissing && approvedMissing) {
        status = 'pending';
        fix("status and isApproved missing: set to 'pending' / false (the model defaults)");
    } else if (statusMissing) {
        status = isApproved ? 'approved' : 'pending';
        fix(`status missing: set to '${status}' from isApproved`);
    } else if (isStatus(doc.status)) {
        status = doc.status;
    } else {
        place?.issues.add('error', place.table, place.at, `status: ${JSON.stringify(String(doc.status))} is not one of ${REVIEW_STATUSES.join(', ')}`);
        status = 'pending';
    }
    if (approvedMissing && !statusMissing) {
        isApproved = status === 'approved';
        fix(`isApproved missing: set to ${isApproved} from status`);
    }
    return { status, isApproved };
};

/** status and isApproved disagree (kept as stored; counted by verify). */
export const reviewContradicts = (row: { status?: string; isApproved?: boolean }): boolean =>
    (row.status === 'approved') !== (row.isApproved === true);

/** A review document → its row. */
export const reviewRow = (doc: SourceDocument, issues: IssueLog): ReviewInsert => {
    const place = placeOf(issues, T.reviews, doc);
    if (absent(doc.rating) || doc.rating === '') issues.add('error', T.reviews, place.at, 'rating is missing');
    if (absent(doc.comment)) issues.add('error', T.reviews, place.at, 'comment is missing');
    if (doc.approvalToken === '') issues.add('fixed', T.reviews, place.at, "approvalToken '' stored as NULL");
    return {
        _id: requiredIdOf(place, '_id', doc._id),
        productId: requiredIdOf(place, 'productId', doc.productId),
        userId: requiredIdOf(place, 'userId', doc.userId),
        userName: requiredText(place, 'userName', doc.userName, 100),
        rating: numberOf(place, 'rating', doc.rating, 0),
        title: textField(place, 'title', doc.title, 120),
        comment: longText(place, 'comment', textField(place, 'comment', doc.comment, Number.MAX_SAFE_INTEGER)),
        verifiedPurchase: boolField(place, 'verifiedPurchase', doc.verifiedPurchase, false),
        ...reviewStatusOf(doc, place),
        approvalToken: absent(doc.approvalToken) || doc.approvalToken === '' ? null : textField(place, 'approvalToken', doc.approvalToken, 128),
        approvalTokenExpiresAt: dateOf(place, 'approvalTokenExpiresAt', doc.approvalTokenExpiresAt),
        approvedBy: idOf(place, 'approvedBy', doc.approvedBy),
        approvedByEmail: textField(place, 'approvedByEmail', doc.approvedByEmail, 254),
        approvedAt: dateOf(place, 'approvedAt', doc.approvedAt),
        rejectionReason: textField(place, 'rejectionReason', doc.rejectionReason, 500),
        ...timestampsOf(place, doc),
    };
};

/** Values a JSON column can't hold as they are (plainJson handles ObjectId, Date, Map and numeric BSON types). */
const jsonProblems = (value: unknown, path: string, out: string[]): void => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) out.push(`${path || 'data'}: ${value} has no JSON form`);
        return;
    }
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
        out.push(`${path || 'data'}: ${typeof value} has no JSON form`);
        return;
    }
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) out.push(`${path || 'data'}: invalid date`);
        return;
    }
    if (value instanceof Map) {
        for (const [k, v] of value) jsonProblems(v, `${path}.${String(k)}`, out);
        return;
    }
    if (Array.isArray(value)) {
        value.forEach((v, i) => jsonProblems(v, `${path}[${i}]`, out));
        return;
    }
    if (value instanceof RegExp) {
        out.push(`${path || 'data'}: a regular expression has no JSON form`);
        return;
    }
    const bson = (value as { _bsontype?: string })._bsontype;
    if (bson) {
        if (!['ObjectId', 'Decimal128', 'Long', 'Double', 'Int32'].includes(bson)) out.push(`${path || 'data'}: a ${bson} has no JSON form`);
        return;
    }
    for (const [k, v] of Object.entries(value)) jsonProblems(v, path ? `${path}.${k}` : k, out);
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !(value as { _bsontype?: string })._bsontype;

/** A site-content document → its row; `data` becomes JSON (plainJson). */
export const siteContentRow = (doc: SourceDocument, issues: IssueLog): SiteContentInsert => {
    const place = placeOf(issues, T.siteContent, doc);
    let data: Record<string, unknown> = {};
    if (absent(doc.data)) {
        issues.add('fixed', T.siteContent, place.at, 'data missing: stored as {} (the model default)');
    } else if (!isPlainObject(doc.data) && !(doc.data instanceof Map)) {
        issues.add('error', T.siteContent, place.at, `data: expected an object, found ${describe(doc.data)}`);
    } else {
        const problems: string[] = [];
        jsonProblems(doc.data, '', problems);
        for (const p of problems) issues.add('error', T.siteContent, place.at, `data.${p}`);
        data = plainJson(doc.data) as Record<string, unknown>;
    }
    return {
        _id: requiredIdOf(place, '_id', doc._id),
        key: requiredText(place, 'key', doc.key, 100),
        data,
        ...timestampsOf(place, doc),
    };
};

/** A newsletter subscriber document → its row. */
export const newsletterRow = (doc: SourceDocument, issues: IssueLog): NewsletterInsert => {
    const place = placeOf(issues, T.newsletter, doc);
    return {
        _id: requiredIdOf(place, '_id', doc._id),
        email: requiredText(place, 'email', doc.email, 254),
        source: textField(place, 'source', doc.source, 50, 'storefront'),
        ...timestampsOf(place, doc),
    };
};

// ---------------------------------------------------------------------------------------------------------------
// Verification helpers

/** JSON with object keys sorted at every level, so MySQL's (or MariaDB's) key order doesn't matter. */
export const stableStringify = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        const entries = Object.keys(value as object)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
        return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
};

const sha = (parts: string[]): string => createHash('sha256').update(parts.sort().join('\n')).digest('hex').slice(0, 16);

/** Rating sums compared at a fixed precision (a DOUBLE sum may differ in the last bits). */
const ratingTotal = (n: number): string => n.toFixed(4);

const rowsOf = async <R>(ctx: VerifyContext, query: ReturnType<typeof sql>): Promise<R[]> => {
    const result = (await ctx.exec.execute(query)) as unknown as [R[]];
    return result[0];
};

const countOf = async (ctx: VerifyContext, query: ReturnType<typeof sql>): Promise<number> => {
    const [row] = await rowsOf<{ n: number | string | null }>(ctx, query);
    return Number(row?.n ?? 0);
};

// ---------------------------------------------------------------------------------------------------------------

/**
 * copy() adds a document's rows only when it reported no error: the copy stops on any error anyway, and this keeps
 * a duplicate or over-long value from surfacing as a less clear SQL error first.
 */
const errorCount = (issues: IssueLog): number => issues.errors().length;

export const catalogArea: CopyArea = {
    name: 'catalog',
    tables: [categories, subCategories, reviews, siteContent, newsletterSubscribers],
    collections: ['categories', 'reviews', 'sitecontents', 'newslettersubscribers'],

    async copy({ source, writer, issues }) {
        const categorySlugs = new UniqueKeys('slug');
        const subIds = new UniqueKeys('sub-category _id');
        for await (const doc of source.documents('categories')) {
            const before = errorCount(issues);
            const { category, subCategories: subs } = categoryRows(doc, issues);
            categorySlugs.claim(placeOf(issues, T.categories, doc), ciKey(category.slug));
            subs.forEach((s) => subIds.claim(placeOf(issues, T.subCategories, doc, `subCategories[${s.position}]`), s._id ?? ''));
            if (errorCount(issues) > before) continue;
            await writer.add(categories, category);
            await writer.addAll(subCategories, subs);
        }

        const productUser = new UniqueKeys('review for this product and user');
        let contradictions = 0;
        for await (const doc of source.documents('reviews')) {
            const before = errorCount(issues);
            const row = reviewRow(doc, issues);
            productUser.claim(placeOf(issues, T.reviews, doc), `${row.productId}|${row.userId}`);
            if (reviewContradicts(row)) contradictions++;
            if (errorCount(issues) > before) continue;
            await writer.add(reviews, row);
        }
        if (contradictions > 0) {
            console.log(`  ⚠️  catalog: ${contradictions} review(s) whose status and isApproved disagree (kept as stored)`);
        }

        const keys = new UniqueKeys('content key');
        for await (const doc of source.documents('sitecontents')) {
            const before = errorCount(issues);
            const row = siteContentRow(doc, issues);
            keys.claim(placeOf(issues, T.siteContent, doc), ciKey(row.key));
            if (errorCount(issues) > before) continue;
            await writer.add(siteContent, row);
        }

        const emails = new UniqueKeys('email');
        for await (const doc of source.documents('newslettersubscribers')) {
            const before = errorCount(issues);
            const row = newsletterRow(doc, issues);
            emails.claim(placeOf(issues, T.newsletter, doc), ciKey(row.email));
            if (errorCount(issues) > before) continue;
            await writer.add(newsletterSubscribers, row);
        }
    },

    async verify(ctx) {
        const checks: Check[] = [];
        const check = (name: string, expected: number | string, actual: number | string) => checks.push({ name, expected, actual });

        // Categories and sub-categories
        let categoryCount = 0;
        let subCount = 0;
        const slugs: string[] = [];
        const subKeys: string[] = [];
        for await (const doc of ctx.source.documents('categories')) {
            categoryCount++;
            slugs.push(typeof doc.slug === 'string' && doc.slug !== '' ? doc.slug : slugify(typeof doc.name === 'string' ? doc.name : ''));
            const list = Array.isArray(doc.subCategories) ? (doc.subCategories as SourceDocument[]) : [];
            subCount += list.length;
            list.forEach((s, i) => subKeys.push(`${String(s._id).toLowerCase()}|${String(doc._id).toLowerCase()}|${i}`));
        }
        check('categories (MongoDB documents)', categoryCount, await countOf(ctx, sql`SELECT COUNT(*) AS n FROM categories`));
        check('category slugs (hash)', sha(slugs), sha((await rowsOf<{ slug: string }>(ctx, sql`SELECT slug FROM categories`)).map((r) => r.slug)));
        check('sub_categories (sum of subCategories)', subCount, await countOf(ctx, sql`SELECT COUNT(*) AS n FROM sub_categories`));
        check(
            'sub-category id|category|position (hash)',
            sha(subKeys),
            sha((await rowsOf<{ k: string }>(ctx, sql`SELECT CONCAT(id, '|', category_id, '|', position) AS k FROM sub_categories`)).map((r) => r.k)),
        );

        // Reviews
        let reviewCount = 0;
        let ratingSum = 0;
        const perStatus: Record<string, number> = Object.fromEntries(REVIEW_STATUSES.map((s) => [s, 0]));
        let flagged = 0;
        let shownAsApproved = 0;
        let contradictions = 0;
        let withToken = 0;
        for await (const doc of ctx.source.documents('reviews')) {
            reviewCount++;
            ratingSum += Number(doc.rating);
            const { status, isApproved } = reviewStatusOf(doc);
            perStatus[status] = (perStatus[status] ?? 0) + 1;
            if (isApproved) flagged++;
            if (status === 'approved' || isApproved) shownAsApproved++;
            if (reviewContradicts({ status, isApproved })) contradictions++;
            if (typeof doc.approvalToken === 'string' && doc.approvalToken !== '') withToken++;
        }
        check('reviews (MongoDB documents)', reviewCount, await countOf(ctx, sql`SELECT COUNT(*) AS n FROM reviews`));
        const [sumRow] = await rowsOf<{ total: number | string | null }>(ctx, sql`SELECT SUM(rating) AS total FROM reviews`);
        check('sum of review ratings', ratingTotal(ratingSum), ratingTotal(Number(sumRow?.total ?? 0)));
        for (const status of REVIEW_STATUSES) {
            check(`reviews with status '${status}'`, perStatus[status], await countOf(ctx, sql`SELECT COUNT(*) AS n FROM reviews WHERE status = ${status}`));
        }
        check('reviews with isApproved', flagged, await countOf(ctx, sql`SELECT COUNT(*) AS n FROM reviews WHERE is_approved = 1`));
        check(
            'approved reviews (status or isApproved)',
            shownAsApproved,
            await countOf(ctx, sql`SELECT COUNT(*) AS n FROM reviews WHERE status = 'approved' OR is_approved = 1`),
        );
        check(
            'reviews whose status and isApproved disagree',
            contradictions,
            await countOf(ctx, sql`SELECT COUNT(*) AS n FROM reviews WHERE (status = 'approved') <> (is_approved = 1)`),
        );
        check('reviews with an approval token', withToken, await countOf(ctx, sql`SELECT COUNT(*) AS n FROM reviews WHERE approval_token IS NOT NULL`));

        // Site content: every block's JSON, key order ignored
        const expectedBlocks: string[] = [];
        let expectedKeys = 0;
        for await (const doc of ctx.source.documents('sitecontents')) {
            const data = absent(doc.data) ? {} : plainJson(doc.data);
            expectedKeys += isPlainObject(data) ? Object.keys(data).length : 0;
            expectedBlocks.push(`${String(doc.key)}=${stableStringify(data)}`);
        }
        const stored = await ctx.exec.select({ key: siteContent.key, data: siteContent.data }).from(siteContent);
        check('site_content (MongoDB documents)', expectedBlocks.length, stored.length);
        check('site_content top-level data keys', expectedKeys, stored.reduce((n, r) => n + (isPlainObject(r.data) ? Object.keys(r.data).length : 0), 0));
        check('site_content data JSON (hash)', sha(expectedBlocks), sha(stored.map((r) => `${r.key}=${stableStringify(r.data)}`)));

        // Newsletter
        check(
            'newsletter_subscribers (MongoDB documents)',
            await ctx.source.count('newslettersubscribers'),
            await countOf(ctx, sql`SELECT COUNT(*) AS n FROM newsletter_subscribers`),
        );
        return checks;
    },
};
