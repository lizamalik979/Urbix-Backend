/**
 * Column types shared by every table (see docs/DATABASE.md).
 *
 * Tables are created with utf8mb4 / utf8mb4_unicode_520_ci, so plain `varchar` / `text` columns compare
 * case-insensitively (the replacement for MongoDB's `$regex /i` and `collation({ strength: 2 })`). The types
 * below cover what must NOT be case-insensitive or needs special handling.
 */
import { customType, datetime } from 'drizzle-orm/mysql-core';

/**
 * A MongoDB-style ID: 24 lowercase hex characters (see ids.ts). Used for every primary key that came from a
 * collection `_id` and for every column that refers to one, so ids keep their values across the migration and
 * keep sorting by creation time.
 */
export const idColumn = customType<{ data: string; driverData: string }>({
    dataType() {
        return 'char(24) CHARACTER SET ascii COLLATE ascii_bin';
    },
});

/**
 * Case-sensitive text: identifiers from other systems (Razorpay ids), hashes, tokens, idempotency keys, cart
 * labels, rate-limit and lock keys. MongoDB compared these byte for byte; so does this column.
 */
export const binaryVarchar = customType<{ data: string; driverData: string; config: { length: number }; configRequired: true }>({
    dataType(config) {
        return `varchar(${config.length}) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`;
    },
});

/**
 * A JSON value. MariaDB stores JSON as LONGTEXT and returns it as a string, MySQL returns it parsed: this type
 * accepts both and always gives back the parsed value.
 */
export const jsonColumn = <T>() =>
    customType<{ data: T; driverData: string }>({
        dataType() {
            return 'json';
        },
        toDriver(value: T): string {
            return JSON.stringify(value);
        },
        fromDriver(value: unknown): T {
            return (typeof value === 'string' ? JSON.parse(value) : value) as T;
        },
    });

/** A UTC timestamp with millisecond precision, read back as a Date (MongoDB dates have ms precision too). */
export const timestamp = (name: string) => datetime(name, { mode: 'date', fsp: 3 });

/** `createdAt` / `updatedAt` as Mongoose `timestamps: true` kept them: set on insert, `updatedAt` on every update. */
export const timestampColumns = () => ({
    createdAt: timestamp('created_at').notNull().$defaultFn(() => new Date()),
    updatedAt: timestamp('updated_at')
        .notNull()
        .$defaultFn(() => new Date())
        .$onUpdate(() => new Date()),
});
