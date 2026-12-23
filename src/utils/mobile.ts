/**
 * Normalize an Indian mobile number to E.164 (+91XXXXXXXXXX), or return null if it isn't one.
 * Accepts "9876543210", "098765 43210", "+91 98765-43210", "919876543210".
 * Used for the optional contact number on an account.
 */
export const normalizeIndianMobile = (input: unknown): string | null => {
    let digits = String(input ?? '').replace(/[\s()\-]/g, '');
    if (digits.startsWith('+')) digits = digits.slice(1);
    if (!/^\d+$/.test(digits)) return null;
    if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
    return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
};
