import crypto from 'crypto';
import { Readable } from 'stream';
import { Client } from 'basic-ftp';
import { ApiError } from './ApiError.js';

/**
 * Product images are stored on Hostinger shared hosting (public_html) and uploaded over FTP(S).
 * The browser never talks to FTP: the admin panel posts files to this API, which pushes them to
 * Hostinger and returns their public URLs. The database only ever stores those URLs.
 *
 * Env:
 *   FTP_HOST          server IP from hPanel → Files → FTP Accounts (an "ftp://" prefix is tolerated)
 *   FTP_PORT          default 21
 *   FTP_USER          full FTP username (e.g. u123456789.uploads)
 *   FTP_PASSWORD
 *   FTP_DIR           folder to upload into, relative to the FTP account's root (default: the root itself,
 *                     which is right when the FTP account is limited to public_html/uploads/products)
 *   FTP_SECURE        "true" (default) for FTPS, "false" for plain FTP
 *   FTP_TLS_SERVERNAME  hostname to check the TLS certificate against when FTP_HOST is an IP
 *   MEDIA_PUBLIC_URL  public URL of that same folder, e.g. https://example.com/uploads/products
 */

const FTP_TIMEOUT_MS = 20_000;

/** Image types we accept, identified by their leading bytes (never by the client's filename or MIME type). */
const sniffImageExtension = (buf: Buffer): string | null => {
    if (buf.length < 12) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
    if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    const head6 = buf.subarray(0, 6).toString('latin1');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif';
    if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
    if (buf.subarray(4, 8).toString('latin1') === 'ftyp') {
        const brand = buf.subarray(8, 12).toString('latin1');
        if (brand === 'avif' || brand === 'avis') return 'avif';
    }
    return null;
};

const readConfig = () => {
    const host = (process.env.FTP_HOST || '').trim().replace(/^ftps?:\/\//i, '').replace(/\/.*$/, '');
    const user = (process.env.FTP_USER || '').trim();
    const password = process.env.FTP_PASSWORD || '';
    const publicBase = (process.env.MEDIA_PUBLIC_URL || '').trim().replace(/\/+$/, '');
    if (!host || !user || !password || !/^https?:\/\/[^<>\s]+$/.test(publicBase)) {
        throw new ApiError(503, 'Image storage is not configured (FTP_* / MEDIA_PUBLIC_URL)');
    }
    const servername = (process.env.FTP_TLS_SERVERNAME || '').trim();
    return {
        host,
        port: Number(process.env.FTP_PORT) || 21,
        user,
        password,
        dir: (process.env.FTP_DIR || '').trim().replace(/^\/+|\/+$/g, ''),
        secure: (process.env.FTP_SECURE || 'true').trim().toLowerCase() !== 'false',
        secureOptions: servername ? { servername } : undefined,
        publicBase,
    };
};

export const isMediaStorageConfigured = (): boolean => {
    try { readConfig(); return true; } catch { return false; }
};

type Config = ReturnType<typeof readConfig>;

const withFtp = async <T>(config: Config, fn: (client: Client) => Promise<T>): Promise<T> => {
    const client = new Client(FTP_TIMEOUT_MS);
    try {
        await client.access({
            host: config.host,
            port: config.port,
            user: config.user,
            password: config.password,
            secure: config.secure,
            secureOptions: config.secureOptions,
        });
        // ensureDir creates the folder if needed and makes it the working directory
        if (config.dir) await client.ensureDir(config.dir);
        return await fn(client);
    } finally {
        client.close();
    }
};

/** Validates every file first, then uploads them all; on any failure the ones already uploaded are deleted. */
export const uploadImages = async (files: Array<{ buffer: Buffer }>): Promise<string[]> => {
    const prepared = files.map((file, i) => {
        const ext = sniffImageExtension(file.buffer);
        if (!ext) throw new ApiError(400, `File ${i + 1} is not a JPEG, PNG, WebP, GIF or AVIF image`);
        return { buffer: file.buffer, name: `${Date.now()}-${crypto.randomBytes(12).toString('hex')}.${ext}` };
    });

    const config = readConfig();
    const uploaded: string[] = [];
    try {
        await withFtp(config, async (client) => {
            for (const { buffer, name } of prepared) {
                await client.uploadFrom(Readable.from(buffer), name);
                uploaded.push(name);
            }
        });
    } catch (err) {
        if (uploaded.length) await deleteByName(config, uploaded);
        if (err instanceof ApiError) throw err;
        console.error('[media] FTP upload failed:', (err as Error)?.message || err);
        throw new ApiError(502, 'Could not store the images. Please try again.');
    }
    return uploaded.map((name) => `${config.publicBase}/${name}`);
};

const deleteByName = async (config: Config, names: string[]): Promise<void> => {
    try {
        await withFtp(config, async (client) => {
            for (const name of names) await client.remove(name).catch(() => undefined);
        });
    } catch (err) {
        console.warn('[media] could not delete images:', (err as Error)?.message || err);
    }
};

/** Deletes images by URL. URLs that don't point into MEDIA_PUBLIC_URL (e.g. old Cloudinary images) are ignored. */
export const deleteImages = async (urls: string[]): Promise<void> => {
    const config = readConfig();
    const names = urls
        .filter((url) => typeof url === 'string' && url.startsWith(`${config.publicBase}/`))
        .map((url) => url.slice(config.publicBase.length + 1))
        .filter((name) => /^[\w-]+\.(jpg|png|gif|webp|avif)$/.test(name));
    if (names.length) await deleteByName(config, names);
};
