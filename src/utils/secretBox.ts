import crypto from 'crypto';

/**
 * Encryption for TOTP secrets and keyed hashing for 2FA backup codes.
 *
 * Key: TWO_FACTOR_ENCRYPTION_KEY (any long random string). If it is not set, a key is derived from
 * JWT_TOKEN_SECRET so existing deployments keep working, but setting a dedicated key is recommended:
 * a database dump alone is then not enough to recover anyone's authenticator secret.
 *
 * Changing keys: new values are always written with the current key, but stored values are read with
 * every key we know, tried in turn: the current key, then TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS
 * (comma-separated old keys), then the key derived from JWT_TOKEN_SECRET. So adding a dedicated key
 * later needs no extra step, and to replace a dedicated key you move the old one to
 * TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS. Secrets are re-encrypted with the current key on use and by the
 * startup backfill; backup codes are one-way hashes and can't be re-keyed, so keep an old key listed
 * until everyone has regenerated their codes. (If you rotate JWT_TOKEN_SECRET while relying on the
 * derived key, list `2fa:<old JWT_TOKEN_SECRET>` in TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS.)
 *
 * Values written before encryption existed were stored in plaintext; they are still accepted and are
 * re-encrypted / re-hashed the next time they are used.
 */
const ENC_PREFIX = 'enc:v1:';
const HASH_PREFIX = 'h:v1:';

const deriveKey = (material: string): Buffer => crypto.createHash('sha256').update(material).digest();

const legacyMaterial = (): string => `2fa:${process.env.JWT_TOKEN_SECRET || ''}`;

/** The key new values are written with. */
const getKey = (): Buffer => deriveKey(process.env.TWO_FACTOR_ENCRYPTION_KEY || legacyMaterial());

/** Every key a stored value may have been written with, current key first. */
const getReadKeys = (): Buffer[] => {
    const previous = String(process.env.TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS || '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
    const materials = [process.env.TWO_FACTOR_ENCRYPTION_KEY || legacyMaterial(), ...previous, legacyMaterial()];
    return [...new Set(materials)].map(deriveKey);
};

/** True when values written with an older key may exist (so re-keying is worth checking for). */
export const hasPreviousKeys = (): boolean => getReadKeys().length > 1;

export const isEncrypted = (value: unknown): value is string => typeof value === 'string' && value.startsWith(ENC_PREFIX);

export const encryptSecret = (plain: string | null | undefined): string => {
    if (!plain) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
    const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENC_PREFIX}${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
};

const decryptWith = (key: Buffer, stored: string): string | null => {
    const [ivB64 = '', tagB64 = '', dataB64 = ''] = stored.slice(ENC_PREFIX.length).split('.');
    try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
    } catch {
        return null; // wrong key (GCM authentication failed) or a damaged value
    }
};

/**
 * Decrypt a stored secret, trying every known key. `stale` is true when it was not encrypted with the
 * current key (or is legacy plaintext), so the caller should store `encryptSecret(plain)` instead.
 * Throws if no configured key can decrypt it.
 */
export const openSecret = (stored: string | null | undefined): { plain: string; stale: boolean } => {
    if (!stored) return { plain: '', stale: false };
    if (!isEncrypted(stored)) return { plain: stored, stale: true }; // legacy plaintext
    const keys = getReadKeys();
    for (let i = 0; i < keys.length; i += 1) {
        const plain = decryptWith(keys[i], stored);
        if (plain !== null) return { plain, stale: i > 0 };
    }
    throw new Error('2FA secret could not be decrypted with any configured key (check TWO_FACTOR_ENCRYPTION_KEY / TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS)');
};

export const decryptSecret = (stored: string | null | undefined): string => openSecret(stored).plain;

export const isHashedCode = (value: unknown): value is string => typeof value === 'string' && value.startsWith(HASH_PREFIX);

const hashWith = (key: Buffer, normalizedCode: string): string =>
    `${HASH_PREFIX}${crypto.createHmac('sha256', key).update(String(normalizedCode)).digest('hex')}`;

/** Keyed hash of a normalized backup code (with the current key). */
export const hashBackupCode = (normalizedCode: string): string => hashWith(getKey(), normalizedCode);

const safeEqualStrings = (a: unknown, b: unknown): boolean => {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
};

/** Compare a normalized code with a stored entry (hashed with any known key, or legacy plaintext normalized by the caller). */
export const backupCodeMatches = (
    normalizedInput: string,
    storedCode: string | null | undefined,
    normalize: (code: unknown) => string
): boolean => {
    if (!storedCode) return false;
    if (isHashedCode(storedCode)) {
        // Check every key (no early exit) so timing doesn't reveal which key matched
        return getReadKeys().reduce((hit, key) => safeEqualStrings(hashWith(key, normalizedInput), storedCode) || hit, false);
    }
    return safeEqualStrings(normalize(storedCode), normalizedInput);
};
