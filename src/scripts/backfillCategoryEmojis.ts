/**
 * Sets a default emoji on categories that don't have one yet (by slug, see utils/categoryEmojis.ts), in the
 * database in DATABASE_URL. Categories with an emoji already chosen are left untouched, so it is safe to run
 * again, e.g. after seeding a catalogue.
 *
 *   npm run backfill:category-emojis
 */
import 'dotenv/config';
import { and, eq } from 'drizzle-orm';
import { closeDb, db } from '../db/pool.js';
import { changedRows } from '../db/tx.js';
import { categories } from '../db/schema/catalog.js';
import { DEFAULT_CATEGORY_EMOJIS } from '../utils/categoryEmojis.js';

const backfill = async (): Promise<number> => {
    let updated = 0;
    for (const [slug, emoji] of Object.entries(DEFAULT_CATEGORY_EMOJIS)) {
        const result = await db
            .update(categories)
            .set({ emoji })
            .where(and(eq(categories.slug, slug), eq(categories.emoji, '')));
        updated += changedRows(result);
    }
    return updated;
};

try {
    const updated = await backfill();
    console.log(`Backfilled emoji on ${updated} categories.`);
} catch (err) {
    console.error(err);
    process.exitCode = 1;
} finally {
    await closeDb();
}
