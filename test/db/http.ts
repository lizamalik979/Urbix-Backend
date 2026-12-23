/**
 * HTTP tests against the real Express app and a throwaway MySQL database.
 *
 *   import { useTestDatabase } from './helpers.js';
 *   import { useTestApp, createTestUser } from './http.js';
 *   const testDb = useTestDatabase();   // first: creates the database the app will use
 *   const api = useTestApp();           // then: starts the app on a free port for this file
 *
 *   test('…', { skip: testDb.skip }, async () => {
 *       const shopper = await createTestUser();                         // a users row + its tokens
 *       const res = await api.post('/api/v1/cart/add', { itemId, size: 'M' }, { token: shopper.token });
 *       assert.equal(res.status, 200);
 *       assert.equal(res.body.success, true);
 *   });
 *
 * Rate limits use the in-memory store here (NODE_ENV is not production), fresh for each test file.
 */
import 'dotenv/config';
import { after, before } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { users, type NewUserRow, type UserRow } from '../../src/db/schema/users.js';
import { eq } from 'drizzle-orm';
import { generateAdminJwtToken, generateJwtToken, hashPassword } from '../../src/services/authTokens.js';

// Tokens need secrets; tests don't depend on the developer's .env having them
process.env.JWT_TOKEN_SECRET ||= 'test-jwt-secret';
process.env.ADMIN_JWT_SECRET ||= 'test-admin-jwt-secret';
// Each request reloads the user, so tests see role and token-version changes at once
process.env.AUTH_CACHE_TTL_MS = '0';

export interface TestResponse<T = any> {
    status: number;
    headers: Headers;
    /** Parsed JSON, or the text when the response isn't JSON. */
    body: T;
}

export interface RequestOptions {
    /** Sent as `Authorization: Bearer <token>`. */
    token?: string;
    headers?: Record<string, string>;
}

export interface TestApi {
    readonly baseUrl: string;
    request<T = any>(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<TestResponse<T>>;
    get<T = any>(path: string, options?: RequestOptions): Promise<TestResponse<T>>;
    post<T = any>(path: string, body?: unknown, options?: RequestOptions): Promise<TestResponse<T>>;
    put<T = any>(path: string, body?: unknown, options?: RequestOptions): Promise<TestResponse<T>>;
    patch<T = any>(path: string, body?: unknown, options?: RequestOptions): Promise<TestResponse<T>>;
    delete<T = any>(path: string, body?: unknown, options?: RequestOptions): Promise<TestResponse<T>>;
}

/** Starts the app for this test file (call after useTestDatabase). Requests go to http://127.0.0.1:<port>. */
export const useTestApp = (): TestApi => {
    let server: Server | null = null;
    let baseUrl = '';

    before(async () => {
        const { app } = await import('../../src/app.js');
        await new Promise<void>((resolve) => {
            server = app.listen(0, '127.0.0.1', () => resolve());
        });
        baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    });

    after(async () => {
        if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    });

    const request = async <T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<TestResponse<T>> => {
        const headers: Record<string, string> = { ...(options.headers ?? {}) };
        if (options.token) headers.authorization = `Bearer ${options.token}`;
        let payload: string | undefined;
        if (body !== undefined) {
            headers['content-type'] ??= 'application/json';
            payload = JSON.stringify(body);
        }
        const res = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
        const text = await res.text();
        let parsed: unknown = text;
        try {
            parsed = text ? JSON.parse(text) : null;
        } catch {
            // not JSON
        }
        return { status: res.status, headers: res.headers, body: parsed as T };
    };

    return {
        get baseUrl() {
            return baseUrl;
        },
        request,
        get: (path, options) => request('GET', path, undefined, options),
        post: (path, body, options) => request('POST', path, body, options),
        put: (path, body, options) => request('PUT', path, body, options),
        patch: (path, body, options) => request('PATCH', path, body, options),
        delete: (path, body, options) => request('DELETE', path, body, options),
    };
};

export interface TestUser {
    row: UserRow;
    /** The plain password (default 'Test@12345'). */
    password: string;
    /** Storefront token. */
    token: string;
    /** Admin-panel token (only accepted by admin routes when role is 'admin'). */
    adminToken: string;
}

let userCounter = 0;

/** Inserts a users row (password hashed) and returns it with tokens. */
export const createTestUser = async (overrides: Partial<NewUserRow> & { password?: string } = {}): Promise<TestUser> => {
    const n = ++userCounter;
    const password = overrides.password ?? 'Test@12345';
    const _id = overrides._id ?? newId();
    await db.insert(users).values({
        name: `Test User ${n}`,
        email: `test-user-${n}-${_id.slice(-6)}@example.test`,
        emailVerified: true,
        role: 'user',
        ...overrides,
        _id,
        password: await hashPassword(password),
    });
    const [row] = await db.select().from(users).where(eq(users._id, _id));
    return { row, password, token: generateJwtToken(row), adminToken: generateAdminJwtToken(row) };
};

/** createTestUser with role 'admin'. */
export const createTestAdmin = (overrides: Partial<NewUserRow> & { password?: string } = {}): Promise<TestUser> =>
    createTestUser({ role: 'admin', ...overrides });
