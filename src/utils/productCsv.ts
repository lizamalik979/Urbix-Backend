/**
 * CSV bulk import and export of products: parsing, turning rows into /product/add bodies, and products back
 * into rows. Pure (no database), so it can be unit tested; services/productImport.ts validates the bodies with
 * the product controller and saves them.
 *
 * One row per variant (pack size / flavour). Rows with the same `handle` (or, without one, the same `name`)
 * form one product; the product-level columns are read from its first row and may be left blank on the rest.
 * A product with option values or a netWeight gets variants (MRP, SKU, GST and nutrition live on variants);
 * a single row with neither is a simple product (price and stock only). Lists (images, ingredients, benefits)
 * are separated with "|". Products without images get a placeholder image (see placeholderImageUrl).
 *
 * The export writes `productId` and `version`: uploading the file again updates those products, and refuses
 * any that changed after the export (e.g. an order reduced their stock).
 */

export interface CsvColumn {
    key: string;
    level: 'product' | 'variant';
    required?: boolean;
    help: string;
}

export const LIST_SEPARATOR = '|';
export const DEFAULT_OPTION_NAME = 'Pack Size';
export const MAX_IMPORT_ROWS = 2000;
/** Option columns per row (option1Name/option1Value … option3Name/option3Value). */
export const OPTION_COUNT = 3;
const OPTIONS = Array.from({ length: OPTION_COUNT }, (_, i) => i + 1);

export const CSV_COLUMNS: CsvColumn[] = [
    // ---- Product (first row of each product) ----
    { key: 'productId', level: 'product', help: 'Filled in by the export: the row then updates that product. Leave blank to create a new product' },
    { key: 'version', level: 'product', help: 'Filled in by the export (e.g. v1765790430123); don\'t edit. The update is refused if the product changed after the export' },
    { key: 'handle', level: 'product', help: 'Groups rows into one product (e.g. "basmati-rice"). Defaults to the name' },
    { key: 'name', level: 'product', required: true, help: 'Product name, up to 200 characters' },
    { key: 'category', level: 'product', required: true, help: 'Category name or slug' },
    { key: 'description', level: 'product', help: 'Up to 5000 characters' },
    { key: 'bestseller', level: 'product', help: 'true / false' },
    { key: 'discount', level: 'product', help: 'Extra discount %, 0-100 (only applies to variants without an MRP)' },
    { key: 'images', level: 'product', help: 'Image URLs separated by |. Blank: a placeholder image' },
    { key: 'weight', level: 'product', help: 'Net weight shown on the product page, e.g. 500' },
    { key: 'weightUnit', level: 'product', help: 'g, kg, ml, l or pcs' },
    { key: 'servings', level: 'product', help: 'e.g. "4-5 people"' },
    { key: 'shelfLife', level: 'product', help: 'e.g. "6 months from packaging"' },
    { key: 'ingredients', level: 'product', help: 'Separated by |, in label order' },
    { key: 'benefits', level: 'product', help: 'Separated by |' },
    // ---- Variant (every row) ----
    { key: 'option1Name', level: 'variant', help: `Defaults to "${DEFAULT_OPTION_NAME}"` },
    { key: 'option1Value', level: 'variant', help: 'e.g. "500 g". Defaults to netWeight + netWeightUnit. No "." or "/"' },
    { key: 'option2Name', level: 'variant', help: 'Optional second option, e.g. "Flavour"' },
    { key: 'option2Value', level: 'variant', help: 'e.g. "Masala"' },
    { key: 'option3Name', level: 'variant', help: 'Optional third option' },
    { key: 'option3Value', level: 'variant', help: '' },
    { key: 'sku', level: 'variant', help: 'Unique across the catalogue' },
    { key: 'barcode', level: 'variant', help: '8, 12, 13 or 14 digit EAN/UPC' },
    { key: 'sellingPrice', level: 'variant', required: true, help: 'Price the shopper pays (INR)' },
    { key: 'mrp', level: 'variant', help: 'MRP (INR), at least the selling price' },
    { key: 'costPrice', level: 'variant', help: 'Your cost (INR), not shown to shoppers' },
    { key: 'gstRate', level: 'variant', help: '0, 5, 12, 18 or 28' },
    { key: 'hsnCode', level: 'variant', help: '4 to 8 digits' },
    { key: 'stock', level: 'variant', help: 'Whole number. Default 0' },
    { key: 'netWeight', level: 'variant', help: 'Pack weight, e.g. 500' },
    { key: 'netWeightUnit', level: 'variant', help: 'g, kg, ml, l or pcs' },
    { key: 'variantImages', level: 'variant', help: 'This variant\'s photos, separated by |. They may differ from the product\'s images. Blank: the product\'s first image' },
    { key: 'isDefault', level: 'variant', help: 'true on the variant shown first. Default: the first row' },
    { key: 'status', level: 'variant', help: 'active (default), draft or hidden' },
    { key: 'energyKcal', level: 'variant', help: 'Per 100 g / 100 ml' },
    { key: 'protein', level: 'variant', help: 'g per 100 g' },
    { key: 'carbohydrates', level: 'variant', help: 'g per 100 g' },
    { key: 'sugar', level: 'variant', help: 'g per 100 g' },
    { key: 'fat', level: 'variant', help: 'g per 100 g' },
    { key: 'saturatedFat', level: 'variant', help: 'g per 100 g' },
    { key: 'sodium', level: 'variant', help: 'mg per 100 g' }
];

const PRODUCT_KEYS = CSV_COLUMNS.filter((c) => c.level === 'product' && c.key !== 'handle').map((c) => c.key);
const NUTRITION_COLUMNS = ['energyKcal', 'protein', 'carbohydrates', 'sugar', 'fat', 'saturatedFat', 'sodium'];
/** Columns that only make sense on a variant: set on a simple product, they would be lost. */
const VARIANT_ONLY = ['sku', 'barcode', 'mrp', 'costPrice', 'gstRate', 'hsnCode', 'variantImages', ...NUTRITION_COLUMNS];

// ==========================================
// CSV text
// ==========================================

/**
 * RFC 4180 parser: quoted fields may hold commas, new lines and doubled quotes ("").
 * Accepts CRLF or LF line ends and a leading UTF-8 BOM (Excel adds one). Blank lines are skipped.
 * Returns rows with the 1-based line each starts on, so errors can point at the spreadsheet row.
 */
export const parseCsv = (input: string): { line: number; cells: string[] }[] => {
    const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
    const rows: { line: number; cells: string[] }[] = [];
    let cells: string[] = [];
    let field = '';
    let quoted = false;
    let line = 1;
    let rowStart = 1;

    const endRow = () => {
        cells.push(field);
        if (cells.length > 1 || cells[0].trim() !== '') rows.push({ line: rowStart, cells });
        cells = [];
        field = '';
    };

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
            } else {
                if (ch === '\n') line++;
                field += ch;
            }
        } else if (ch === '"' && field.trim() === '') {
            field = '';
            quoted = true;
        } else if (ch === ',') {
            cells.push(field);
            field = '';
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            endRow();
            line++;
            rowStart = line;
        } else {
            field += ch;
        }
    }
    if (quoted) throw new Error(`Line ${rowStart}: a quoted field is never closed`);
    if (field !== '' || cells.length > 0) endRow();
    return rows;
};

const escapeCell = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value);
    // A leading = + - @ would run as a formula in Excel; a quote mark keeps it as text
    const safe = /^[=+\-@\t\r]/.test(text) && !/^-?\d/.test(text) ? `'${text}` : text;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Rows → CSV text (CRLF line ends, as Excel writes them). */
export const toCsv = (rows: unknown[][]): string => rows.map((row) => row.map(escapeCell).join(',')).join('\r\n') + '\r\n';

// ==========================================
// Placeholder images
// ==========================================

export const PLACEHOLDER_IMAGE_HOST = 'https://placehold.co/';

// Soft backgrounds with dark text, picked per category so a category's placeholders look alike
const PLACEHOLDER_COLOURS: [string, string][] = [
    ['FDE68A', '78350F'], ['BBF7D0', '14532D'], ['FECACA', '7F1D1D'], ['BFDBFE', '1E3A8A'],
    ['DDD6FE', '4C1D95'], ['FED7AA', '7C2D12'], ['A7F3D0', '064E3B'], ['FBCFE8', '831843']
];

const hash = (text: string): number => {
    let h = 0;
    for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h;
};

/** A square PNG with the product's name on it, coloured by category. Stand-in until a real photo is uploaded. */
export const placeholderImageUrl = (name: string, category = ''): string => {
    const [bg, fg] = PLACEHOLDER_COLOURS[hash(category.toLowerCase()) % PLACEHOLDER_COLOURS.length];
    const text = name.length > 60 ? `${name.slice(0, 57)}...` : name;
    return `${PLACEHOLDER_IMAGE_HOST}800x800/${bg}/${fg}/png?text=${encodeURIComponent(text)}&font=poppins`;
};

/** True for images made by placeholderImageUrl, e.g. to find the products that still need real photos. */
export const isPlaceholderImageUrl = (url: unknown): boolean => typeof url === 'string' && url.startsWith(PLACEHOLDER_IMAGE_HOST);

// ==========================================
// Rows → product bodies
// ==========================================

export interface CsvProduct {
    /** Grouping key as written (handle, or the name when there's no handle). */
    handle: string;
    /** Spreadsheet row numbers (header is row 1), one per variant, in the order of `input.variants`. */
    rows: number[];
    /** The product this updates (from the export), or null to create one. */
    productId: string | null;
    /** The product's updatedAt (ms) when it was exported, or null when not given. */
    version: number | null;
    /** A body for POST /product/add (see controllers/product.controller.ts prepareNewProduct). */
    input: {
        name: string;
        category: string;
        description: string;
        bestseller: boolean;
        discount: string;
        images: string[];
        attributes: { name: string; values: string[] }[];
        variants: Record<string, unknown>[];
        specifications: Record<string, unknown>;
        /** Simple products (no variants) only. */
        price?: string;
        stock?: string;
    };
    /** True when the product had no images and got a placeholder. */
    placeholderImages: boolean;
}

export interface CsvRowError {
    rows: number[];
    product: string;
    message: string;
}

const splitList = (value: string): string[] =>
    value.split(LIST_SEPARATOR).map((s) => s.trim()).filter(Boolean);

const readBool = (value: string): boolean | null | 'invalid' => {
    const v = value.trim().toLowerCase();
    if (v === '') return null;
    if (['true', 'yes', 'y', '1'].includes(v)) return true;
    if (['false', 'no', 'n', '0'].includes(v)) return false;
    return 'invalid';
};

/** Excel shows long numbers as 8.90123E+12 and saves them that way, losing digits. */
const EXCEL_NUMBER = /^\d+(\.\d+)?E\+\d+$/i;

/** HSN codes are 4, 6 or 8 digits; Excel drops the leading 0 of chapters 01-09 (0902 → 902), so put it back. */
export const fixHsn = (value: string): string => (/^\d{3}$|^\d{5}$|^\d{7}$/.test(value) ? `0${value}` : value);

/**
 * "500" + "g" → "500 g". Option values can't contain "." (they become cart keys), so 1.5 kg is written
 * as "1500 g" and any other decimal with a comma ("2,5 g").
 */
export const packLabel = (weight: string, unit: string): string => {
    const amount = Number(weight);
    if (!weight.trim() || !Number.isFinite(amount) || amount <= 0) return '';
    let u = (unit.trim().toLowerCase() || 'g');
    let a = amount;
    if (!Number.isInteger(a) && (u === 'kg' || u === 'l')) {
        a = Math.round(a * 1000 * 100) / 100;
        u = u === 'kg' ? 'g' : 'ml';
    }
    return `${String(a).replace('.', ',')} ${u}`;
};

/**
 * Turn CSV text into product bodies. Problems with the file itself (unknown columns, missing required
 * columns, conflicting product values, bad booleans) are returned as errors; field values are otherwise
 * passed through for the product controller to validate.
 */
export const csvToProducts = (text: string): { products: CsvProduct[]; errors: CsvRowError[]; rowCount: number } => {
    const errors: CsvRowError[] = [];
    let parsed: { line: number; cells: string[] }[];
    try {
        parsed = parseCsv(text);
    } catch (err) {
        return { products: [], errors: [{ rows: [], product: '', message: (err as Error).message }], rowCount: 0 };
    }
    if (parsed.length < 2) {
        return { products: [], errors: [{ rows: [], product: '', message: 'The file has no product rows (row 1 must be the column names)' }], rowCount: 0 };
    }
    const rowCount = parsed.length - 1;
    if (rowCount > MAX_IMPORT_ROWS) {
        return { products: [], errors: [{ rows: [], product: '', message: `At most ${MAX_IMPORT_ROWS} rows per file (this one has ${rowCount}); split it into several files` }], rowCount };
    }

    // ---- Header: names are matched case-insensitively and ignoring spaces, so "Selling Price" works ----
    const canonical = new Map(CSV_COLUMNS.map((c) => [c.key.toLowerCase(), c.key]));
    const header = parsed[0].cells.map((h) => h.trim());
    const columnOf: (string | null)[] = [];
    const unknown: string[] = [];
    header.forEach((h) => {
        const key = canonical.get(h.replace(/[\s_-]+/g, '').toLowerCase()) ?? null;
        if (h && !key) unknown.push(h);
        if (key && columnOf.includes(key)) unknown.push(`${h} (twice)`);
        columnOf.push(key && !columnOf.includes(key) ? key : null);
    });
    const missing = CSV_COLUMNS.filter((c) => c.required && !columnOf.includes(c.key)).map((c) => c.key);
    if (unknown.length || missing.length) {
        const parts = [];
        if (missing.length) parts.push(`missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
        if (unknown.length) parts.push(`unknown column${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);
        return { products: [], errors: [{ rows: [1], product: '', message: `Header row: ${parts.join('; ')}. Download the template for the column names` }], rowCount };
    }

    // ---- Group rows into products, keeping first-appearance order ----
    type Row = { line: number; get: (key: string) => string };
    const groups = new Map<string, { handle: string; rows: Row[] }>();
    for (const { line, cells } of parsed.slice(1)) {
        const values = new Map<string, string>();
        // A leading ' before = + - @ was added by toCsv to stop spreadsheet formulas; take it off again
        columnOf.forEach((key, i) => { if (key) values.set(key, (cells[i] ?? '').trim().replace(/^'(?=[=+\-@])/, '')); });
        const row: Row = { line, get: (key) => values.get(key) ?? '' };
        const handle = row.get('handle') || row.get('name');
        if (!handle) {
            errors.push({ rows: [line], product: '', message: 'Needs a handle or a name' });
            continue;
        }
        const key = handle.toLowerCase();
        if (!groups.has(key)) groups.set(key, { handle, rows: [] });
        groups.get(key)!.rows.push(row);
    }

    const products: CsvProduct[] = [];
    for (const { handle, rows } of groups.values()) {
        const lines = rows.map((r) => r.line);
        const fail = (message: string, at: number[] = lines) => errors.push({ rows: at, product: handle, message });
        const first = rows[0];
        const before = errors.length;

        // Product-level values come from the first row; later rows may repeat them or leave them blank
        for (const key of PRODUCT_KEYS) {
            const clash = rows.slice(1).find((r) => r.get(key) && r.get(key) !== first.get(key));
            if (clash) fail(`"${key}" is "${clash.get(key)}" here but "${first.get(key)}" on row ${first.line}; leave it blank on later rows`, [clash.line]);
        }
        const name = first.get('name');
        if (!name) fail('name is required', [first.line]);
        const bestseller = readBool(first.get('bestseller'));
        if (bestseller === 'invalid') fail('bestseller must be true or false', [first.line]);

        const productId = first.get('productId');
        if (productId && !/^[a-f0-9]{24}$/i.test(productId)) {
            fail(`productId "${productId}" isn't valid${EXCEL_NUMBER.test(productId) ? ' (a spreadsheet turned it into a number; format the column as Text and copy it from the export again)' : ''}. Leave it blank to create a new product`, [first.line]);
        }
        const versionText = first.get('version');
        if (versionText && !/^v\d{10,}$/.test(versionText)) fail(`version "${versionText}" isn't valid; copy it from the export, or leave it blank`, [first.line]);
        if (versionText && !productId) fail('version is only used together with productId', [first.line]);

        for (const row of rows) {
            for (const key of ['sku', 'barcode']) {
                if (EXCEL_NUMBER.test(row.get(key))) fail(`${key} "${row.get(key)}" was turned into a number by a spreadsheet; format the column as Text and type it again`, [row.line]);
            }
        }

        // Product photos: the images column. Variants may also have photos of their own (kept on the variant only);
        // without an images column those become the product's photos, and without any a placeholder is used
        const productImages = splitList(first.get('images'));
        if (productImages.length === 0) {
            for (const row of rows) {
                for (const url of splitList(row.get('variantImages'))) if (!productImages.includes(url)) productImages.push(url);
            }
        }
        const placeholder = productImages.length === 0;
        if (placeholder && name) productImages.push(placeholderImageUrl(name, first.get('category')));

        const specifications = {
            weight: first.get('weight'),
            weightUnit: first.get('weightUnit').toLowerCase(),
            servings: first.get('servings'),
            shelfLife: first.get('shelfLife'),
            ingredients: splitList(first.get('ingredients')),
            benefits: splitList(first.get('benefits'))
        };
        const base = {
            handle,
            rows: lines,
            productId: productId || null,
            version: versionText ? Number(versionText.slice(1)) : null,
            placeholderImages: placeholder
        };
        const common = {
            name,
            category: first.get('category'),
            description: first.get('description'),
            bestseller: bestseller === true,
            discount: first.get('discount'),
            images: productImages,
            specifications
        };

        // ---- A single row without options or pack weight: a simple product, without variants ----
        const hasOptions = rows.some((r) => OPTIONS.some((n) => r.get(`option${n}Name`) || r.get(`option${n}Value`)));
        if (rows.length === 1 && !hasOptions && !first.get('netWeight')) {
            const variantOnly = VARIANT_ONLY.filter((key) => first.get(key));
            if (variantOnly.length > 0) {
                fail(`${variantOnly.join(', ')} ${variantOnly.length === 1 ? 'needs' : 'need'} a variant: also set netWeight (or option1Value)`, [first.line]);
            }
            if (first.get('status') && first.get('status').toLowerCase() !== 'active') fail('status needs a variant: also set netWeight (or option1Value)', [first.line]);
            if (errors.length > before) continue;
            products.push({
                ...base,
                input: { ...common, attributes: [], variants: [], price: first.get('sellingPrice'), stock: first.get('stock') || '0' }
            });
            continue;
        }

        // ---- Option names: the first row that names them; option 1 defaults to "Pack Size" ----
        const optionNames = OPTIONS.map((n) => {
            const named = rows.find((r) => r.get(`option${n}Name`));
            return named ? named.get(`option${n}Name`) : (n === 1 ? DEFAULT_OPTION_NAME : '');
        });
        OPTIONS.forEach((n, i) => {
            const odd = rows.find((r) => r.get(`option${n}Name`) && r.get(`option${n}Name`) !== optionNames[i]);
            if (odd) fail(`option${n}Name is "${odd.get(`option${n}Name`)}" here but "${optionNames[i]}" on another row of this product`, [odd.line]);
            if (n > 1 && !optionNames[i] && rows.some((r) => r.get(`option${n}Value`))) fail(`option${n}Value is set but no row has an option${n}Name`);
        });
        const usedNames = optionNames.filter(Boolean).map((o) => o.toLowerCase());
        if (new Set(usedNames).size !== usedNames.length) fail('The option names of a product must differ');

        const optionValues: string[][] = OPTIONS.map(() => []);
        const variants: Record<string, unknown>[] = [];
        let anyDefault = false;
        for (const row of rows) {
            const chosen: Record<string, string> = {};
            OPTIONS.forEach((n, i) => {
                const value = row.get(`option${n}Value`) || (n === 1 ? packLabel(row.get('netWeight'), row.get('netWeightUnit')) : '');
                if (n === 1 && !value) fail('option1Value is required when a product has several rows (or set netWeight)', [row.line]);
                if (!value || !optionNames[i]) return;
                chosen[optionNames[i]] = value;
                if (!optionValues[i].includes(value)) optionValues[i].push(value);
            });

            const isDefault = readBool(row.get('isDefault'));
            if (isDefault === 'invalid') fail('isDefault must be true or false', [row.line]);
            if (isDefault === true) anyDefault = true;

            const ownImages = splitList(row.get('variantImages'));
            const nutrition: Record<string, string> = {};
            for (const key of NUTRITION_COLUMNS) nutrition[key] = row.get(key);

            variants.push({
                optionValues: chosen,
                status: row.get('status').toLowerCase() || 'active',
                isDefault: isDefault === true,
                images: ownImages.length > 0 ? ownImages : productImages.slice(0, 1),
                sku: row.get('sku'),
                barcode: row.get('barcode'),
                sellingPrice: row.get('sellingPrice'),
                mrp: row.get('mrp'),
                costPrice: row.get('costPrice'),
                gstRate: row.get('gstRate'),
                hsnCode: fixHsn(row.get('hsnCode')),
                stock: row.get('stock') || '0',
                netWeight: row.get('netWeight'),
                netWeightUnit: row.get('netWeightUnit').toLowerCase(),
                nutrition
            });
        }
        // Without an explicit default, the first active row is preselected on the storefront
        if (!anyDefault && variants.length > 0) {
            (variants.find((v) => v.status === 'active') ?? variants[0]).isDefault = true;
        }
        if (errors.length > before) continue;

        const attributes = OPTIONS
            .map((_, i) => ({ name: optionNames[i], values: optionValues[i] }))
            .filter((a) => a.name && a.values.length > 0);

        products.push({ ...base, input: { ...common, attributes, variants } });
    }
    return { products, errors, rowCount };
};

// ==========================================
// Products → rows (export)
// ==========================================

/** The stored product fields the export reads (a lean Product document). */
export interface ExportableProduct {
    _id: unknown;
    name: string;
    category: string;
    description?: string;
    price?: number;
    stock?: number;
    discount?: number;
    bestseller?: boolean;
    image?: unknown[];
    sizes?: unknown[];
    attributes?: { name: string; values: string[] }[];
    variants?: Record<string, any>[];
    specifications?: Record<string, any> | null;
    updatedAt?: Date | string | null;
}

const imageUrlOf = (img: unknown): string =>
    typeof img === 'object' && img !== null && 'src' in img ? String((img as { src: unknown }).src) : String(img);

const cell = (value: unknown): string | number => (value === null || value === undefined ? '' : (value as string | number));

const slug = (text: string): string =>
    text.toLowerCase().replace(/[^\w\s-]/g, '').replace(/[\s_-]+/g, '-').replace(/^-+|-+$/g, '') || 'product';

/** The `version` written for a product: its last update time, as text a spreadsheet leaves alone. */
export const exportVersion = (updatedAt: Date | string | null | undefined): string => {
    const ms = updatedAt ? new Date(updatedAt).getTime() : NaN;
    return Number.isFinite(ms) ? `v${ms}` : '';
};

/**
 * Products → CSV in the import format, so the file can be edited and uploaded again.
 * Skipped (returned by name): products that use the old per-option fields without variants (sizes, sizeStock,
 * variantPrices) or have more than OPTION_COUNT options; the CSV can't describe them without losing data.
 */
export const productsToCsv = (products: ExportableProduct[]): { csv: string; exported: number; skipped: string[] } => {
    const header = CSV_COLUMNS.map((c) => c.key);
    const rows: unknown[][] = [header];
    const skipped: string[] = [];
    const handles = new Set<string>();
    let exported = 0;

    for (const p of products) {
        const variants = p.variants ?? [];
        const attributes = p.attributes ?? [];
        if ((variants.length === 0 && (attributes.length > 0 || (p.sizes ?? []).length > 0)) || attributes.length > OPTION_COUNT) {
            skipped.push(p.name);
            continue;
        }
        exported++;

        let handle = slug(p.name);
        for (let n = 2; handles.has(handle); n++) handle = `${slug(p.name)}-${n}`;
        handles.add(handle);

        const images = (p.image ?? []).map(imageUrlOf).filter(Boolean);
        const spec = p.specifications ?? {};
        const productCells: Record<string, unknown> = {
            productId: String(p._id),
            version: exportVersion(p.updatedAt),
            handle,
            name: p.name,
            category: p.category,
            description: p.description ?? '',
            bestseller: p.bestseller ? 'true' : 'false',
            discount: p.discount ? p.discount : '',
            images: images.join(LIST_SEPARATOR),
            weight: cell(spec.weight),
            weightUnit: spec.weight !== null && spec.weight !== undefined ? cell(spec.weightUnit) : '',
            servings: cell(spec.servings),
            shelfLife: cell(spec.shelfLife),
            ingredients: (spec.ingredients ?? []).join(LIST_SEPARATOR),
            benefits: (spec.benefits ?? []).join(LIST_SEPARATOR)
        };
        const toRow = (values: Record<string, unknown>) => header.map((key) => cell(values[key]));

        if (variants.length === 0) {
            rows.push(toRow({ ...productCells, sellingPrice: p.price, stock: p.stock ?? 0 }));
            continue;
        }
        variants.forEach((v, i) => {
            const options: { name: string; value: string }[] = v.options ?? [];
            const values: Record<string, unknown> = i === 0 ? { ...productCells } : { handle };
            attributes.forEach((attr, a) => {
                values[`option${a + 1}Name`] = attr.name;
                values[`option${a + 1}Value`] = options.find((o) => o.name === attr.name)?.value ?? '';
            });
            const own: string[] = (v.images ?? []).map(imageUrlOf);
            const nutrition = v.nutrition ?? {};
            rows.push(toRow({
                ...values,
                sku: v.sku,
                barcode: v.barcode,
                sellingPrice: v.price,
                mrp: v.mrp,
                costPrice: v.costPrice,
                gstRate: v.gstRate,
                hsnCode: v.hsnCode,
                stock: v.stock ?? 0,
                netWeight: v.netWeight,
                netWeightUnit: v.netWeight !== null && v.netWeight !== undefined ? v.netWeightUnit : '',
                // Only when they differ from the default (the product's first image)
                variantImages: own.length === 1 && own[0] === images[0] ? '' : own.join(LIST_SEPARATOR),
                isDefault: v.isDefault ? 'true' : 'false',
                status: v.status ?? 'active',
                ...Object.fromEntries(NUTRITION_COLUMNS.map((key) => [key, nutrition[key]]))
            }));
        });
    }
    return { csv: '﻿' + toCsv(rows), exported, skipped };
};

/** The downloadable template: the column names, then example rows (a product in two packs, one with a single pack). */
export const templateCsv = (): string => {
    const header = CSV_COLUMNS.map((c) => c.key);
    const row = (values: Record<string, string | number>) => header.map((key) => values[key] ?? '');
    return '﻿' + toCsv([
        header,
        row({
            handle: 'classic-salted-chips', name: 'Classic Salted Potato Chips', category: 'Chips & Crisps',
            description: 'Thin, crunchy potato chips with a pinch of sea salt.', bestseller: 'true',
            weight: 50, weightUnit: 'g', shelfLife: '4 months from packaging',
            ingredients: 'Potato|Edible vegetable oil|Iodised salt', benefits: 'No added MSG|Vegetarian',
            option1Name: 'Pack Size', option1Value: '50 g', sku: 'CHP-SALT-50', sellingPrice: 20, mrp: 20, gstRate: 5,
            hsnCode: '2005', stock: 120, netWeight: 50, netWeightUnit: 'g', isDefault: 'true',
            energyKcal: 536, protein: 6.5, carbohydrates: 53, sugar: 0.5, fat: 34, saturatedFat: 15, sodium: 520
        }),
        row({
            handle: 'classic-salted-chips', option1Value: '150 g', sku: 'CHP-SALT-150', sellingPrice: 55, mrp: 60,
            gstRate: 5, hsnCode: '2005', stock: 80, netWeight: 150, netWeightUnit: 'g',
            energyKcal: 536, protein: 6.5, carbohydrates: 53, sugar: 0.5, fat: 34, saturatedFat: 15, sodium: 520
        }),
        row({
            name: 'Organic Wild Honey', category: 'Sauces & Spreads', description: 'Raw, unprocessed forest honey.',
            images: 'https://example.com/uploads/products/honey-front.jpg|https://example.com/uploads/products/honey-back.jpg',
            weight: 500, weightUnit: 'g', shelfLife: '24 months from packaging', ingredients: 'Honey',
            sku: 'SAU-HONEY-500', sellingPrice: 349, mrp: 399, gstRate: 5, hsnCode: '0409', stock: 40, netWeight: 500, netWeightUnit: 'g'
        })
    ]);
};
