import { generateSecret, generateURI, verifySync } from 'otplib';
import QRCode from 'qrcode';
import crypto from 'crypto';

/**
 * Generate a new Base32 secret for TOTP
 */
export const createTOTPSecret = (): string => {
    return generateSecret();
};

/**
 * Generate an otpauth URI for Authenticator apps
 */
export const createTOTPUri = (email: string, secret: string, issuer = 'Urbix Store') => {
    return generateURI({
        issuer,
        label: email,
        secret
    });
};

/**
 * Generate a QR Code Data URL from the otpauth URI
 */
export const createQRCodeDataURL = async (otpauthUri: string) => {
    return await QRCode.toDataURL(otpauthUri, {
        errorCorrectionLevel: 'M',
        margin: 2,
        width: 256
    });
};

/**
 * Verify a 6-digit TOTP code against a secret and return the time step it matched, or null.
 * epochTolerance: 30 allows +/- 1 step (30s window) for network/device time drift.
 * `afterTimeStep` rejects codes from that step or earlier (each code may be used only once).
 */
export const matchTOTPCode = (
    token: unknown,
    secret: string | null | undefined,
    afterTimeStep?: number | null
): number | null => {
    if (!token || !secret) return null;
    const cleanToken = String(token).trim();
    const result = verifySync({
        token: cleanToken,
        secret,
        epochTolerance: 30,
        ...(typeof afterTimeStep === 'number' && { afterTimeStep })
    });
    // verifySync's result type also covers HOTP, which has no time step
    return result?.valid === true && 'timeStep' in result ? result.timeStep : null;
};

/** Verify a 6-digit TOTP code against a secret (without replay protection; see matchTOTPCode). */
export const verifyTOTPCode = (token: unknown, secret: string | null | undefined): boolean =>
    matchTOTPCode(token, secret) !== null;

/**
 * Generate 8 single-use recovery / backup codes formatted as XXXX-XXXX
 */
export const generateBackupCodes = (count = 8) => {
    const codes: string[] = [];
    for (let i = 0; i < count; i++) {
        const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
        codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
    }
    return codes;
};

/**
 * Normalize a backup code by removing spaces/hyphens and uppercasing
 */
export const normalizeBackupCode = (code: unknown): string => {
    if (!code) return '';
    return String(code).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
};
