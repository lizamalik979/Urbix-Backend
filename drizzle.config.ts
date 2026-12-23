/**
 * drizzle-kit settings. Generate migrations with `npm run db:generate` (not `drizzle-kit generate` directly):
 * it also adds the table options and EXTRA_DDL that drizzle-kit can't express (see src/db/ddl.ts).
 */
import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
    dialect: 'mysql',
    schema: './src/db/schema/index.ts',
    out: './drizzle',
    dbCredentials: { url: process.env.DATABASE_URL ?? '' },
    strict: true,
    verbose: true,
});
