/**
 * Categories and sub-categories, reviews, site content, newsletter (was category / review / siteContent /
 * newsletter .model.ts). Owner: catalogue area.
 */
import { boolean, double, foreignKey, index, int, mysqlTable, text, uniqueIndex, varchar } from 'drizzle-orm/mysql-core';
import { binaryVarchar, idColumn, jsonColumn, timestamp, timestampColumns } from '../columns.js';
import { newId } from '../ids.js';

export const categories = mysqlTable(
    'categories',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        name: varchar('name', { length: 100 }).notNull(),
        slug: varchar('slug', { length: 150 }).notNull(),
        description: varchar('description', { length: 500 }).notNull().default(''),
        image: varchar('image', { length: 1024 }).notNull().default(''),
        emoji: varchar('emoji', { length: 32 }).notNull().default(''),
        ...timestampColumns(),
    },
    (t) => [index('idx_categories_name').on(t.name), uniqueIndex('uniq_categories_slug').on(t.slug)],
);

/** Sub-categories were stored inside their category, in list order (`position`), each with its own id. */
export const subCategories = mysqlTable(
    'sub_categories',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        categoryId: idColumn('category_id').notNull(),
        position: int('position').notNull(),
        name: varchar('name', { length: 100 }).notNull(),
        slug: varchar('slug', { length: 150 }).notNull(),
        description: varchar('description', { length: 500 }).notNull().default(''),
        image: varchar('image', { length: 1024 }).notNull().default(''),
        emoji: varchar('emoji', { length: 32 }).notNull().default(''),
        // Older sub-categories may have no timestamps
        createdAt: timestamp('created_at').$defaultFn(() => new Date()),
        updatedAt: timestamp('updated_at')
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (t) => [
        index('idx_sub_categories_category').on(t.categoryId, t.position),
        foreignKey({ name: 'fk_sub_categories_category', columns: [t.categoryId], foreignColumns: [categories._id] }).onDelete('cascade'),
    ],
);

export const REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;

export const reviews = mysqlTable(
    'reviews',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        productId: idColumn('product_id').notNull(),
        userId: idColumn('user_id').notNull(),
        userName: varchar('user_name', { length: 100 }).notNull(),
        rating: double('rating').notNull(),
        title: varchar('title', { length: 120 }).notNull().default(''),
        comment: text('comment').notNull(),
        verifiedPurchase: boolean('verified_purchase').notNull().default(false),
        status: varchar('status', { length: 10, enum: REVIEW_STATUSES }).notNull().default('pending'),
        isApproved: boolean('is_approved').notNull().default(false),
        // SHA-256 of the one-time email moderation token. Never sent to clients.
        approvalToken: binaryVarchar('approval_token', { length: 128 }),
        approvalTokenExpiresAt: timestamp('approval_token_expires_at'),
        approvedBy: idColumn('approved_by'),
        approvedByEmail: varchar('approved_by_email', { length: 254 }).notNull().default(''),
        approvedAt: timestamp('approved_at'),
        rejectionReason: varchar('rejection_reason', { length: 500 }).notNull().default(''),
        ...timestampColumns(),
    },
    (t) => [
        // One review per user per product
        uniqueIndex('uniq_reviews_product_user').on(t.productId, t.userId),
        index('idx_reviews_product_created').on(t.productId, t.createdAt, t._id),
        index('idx_reviews_product_status').on(t.productId, t.status),
        index('idx_reviews_user').on(t.userId),
        index('idx_reviews_status').on(t.status),
        index('idx_reviews_is_approved').on(t.isApproved),
        index('idx_reviews_approval_token').on(t.approvalToken),
    ],
);

/** Free-form storefront content (banners, promos, ...), one JSON document per key. */
export const siteContent = mysqlTable(
    'site_content',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        // KEY is a reserved word in SQL, hence the column name
        key: varchar('content_key', { length: 100 }).notNull(),
        data: jsonColumn<Record<string, unknown>>()('data').notNull().$default(() => ({})),
        ...timestampColumns(),
    },
    (t) => [uniqueIndex('uniq_site_content_key').on(t.key)],
);

export const newsletterSubscribers = mysqlTable(
    'newsletter_subscribers',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        email: varchar('email', { length: 254 }).notNull(),
        source: varchar('source', { length: 50 }).notNull().default('storefront'),
        ...timestampColumns(),
    },
    (t) => [uniqueIndex('uniq_newsletter_subscribers_email').on(t.email)],
);

export type CategoryRow = typeof categories.$inferSelect;
export type SubCategoryRow = typeof subCategories.$inferSelect;
export type ReviewRow = typeof reviews.$inferSelect;
export type SiteContentRow = typeof siteContent.$inferSelect;
export type NewsletterSubscriberRow = typeof newsletterSubscribers.$inferSelect;
