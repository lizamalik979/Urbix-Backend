/**
 * Write a large dummy food catalogue as bulk-import CSVs (see utils/dummyCatalog.ts), split into files the
 * import accepts (at most MAX_IMPORT_ROWS rows each, a product never split across files).
 *
 *   npm run catalog:generate                              # 1200 products → samples/generated/
 *   npm run catalog:generate -- --count=5000 --seed=7
 *   npm run catalog:generate -- --rows-per-file=500       # smaller files, e.g. for the admin upload
 *
 * Then load them with `npm run seed:dummy-food -- --file=samples/generated` (or upload each file in the admin).
 * Same count and seed → same files.
 */
import fs from 'fs/promises';
import path from 'path';
import { generateDummyCatalog, toCsvParts } from '../utils/dummyCatalog.js';
import { MAX_IMPORT_ROWS } from '../utils/productCsv.js';

const arg = (name: string): string | undefined => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : undefined;
};

const intArg = (name: string, fallback: number): number => {
    const raw = arg(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive whole number`);
    return n;
};

const main = async () => {
    const count = intArg('count', 1200);
    const seed = intArg('seed', 42);
    const rowsPerFile = Math.min(intArg('rows-per-file', 1000), MAX_IMPORT_ROWS);
    const outDir = path.resolve(arg('out') ?? 'samples/generated');

    const catalog = generateDummyCatalog({ count, seed });
    const parts = toCsvParts(catalog, rowsPerFile);

    await fs.mkdir(outDir, { recursive: true });
    // Old parts from a bigger run would otherwise be imported too
    for (const f of await fs.readdir(outDir)) if (/^dummy-catalog-part-\d+\.csv$/.test(f)) await fs.rm(path.join(outDir, f));
    const width = String(parts.length).length < 2 ? 2 : String(parts.length).length;
    for (const [i, part] of parts.entries()) {
        const file = path.join(outDir, `dummy-catalog-part-${String(i + 1).padStart(width, '0')}.csv`);
        await fs.writeFile(file, part.csv);
        console.log(`${path.relative(process.cwd(), file)}: ${part.products} products, ${part.rows} rows, ${(Buffer.byteLength(part.csv) / 1024).toFixed(0)} KB`);
    }
    const rows = parts.reduce((n, p) => n + p.rows, 0);
    console.log(`${count} products (${rows} variants) in ${parts.length} file(s), seed ${seed}. ${catalog.poolSize} combinations available.`);
};

main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
});
