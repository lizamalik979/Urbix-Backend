/**
 * Money handling for the store. Everything is charged in Indian rupees.
 *
 * Prices and order totals are stored in rupees (e.g. 499.5) for display, but any amount that goes to
 * or comes from a payment gateway is an integer number of paise. Convert only through these helpers,
 * so rupee/paise conversion happens in exactly one place.
 */

/** ISO 4217 code of the only currency the store accepts. */
export const CURRENCY = 'INR' as const;

/** Rupees (number or numeric string) → integer paise, rounding half a paisa up. */
export const toPaise = (rupees: number | string): number => {
    const value = Number(rupees);
    if (!Number.isFinite(value)) throw new RangeError(`Not a valid rupee amount: ${String(rupees)}`);
    // 1.005 is stored as 1.00499…, so 1.005 * 100 = 100.49999…; trimming to 15 significant digits
    // removes that binary noise (→ 100.5) before rounding
    return Math.round(Number((value * 100).toPrecision(15)));
};

/** Integer paise → rupees with at most two decimals. */
export const fromPaise = (paise: number): number => {
    if (!Number.isSafeInteger(paise)) throw new RangeError(`Paise must be an integer, got ${String(paise)}`);
    return paise / 100;
};

/** Paise expected for a stored payment record (older records only have the rupee `amount`). */
export const expectedPaise = (payment: { amountPaise?: number | null; amount: number }): number =>
    typeof payment.amountPaise === 'number' && Number.isSafeInteger(payment.amountPaise)
        ? payment.amountPaise
        : toPaise(payment.amount);

/** True when the gateway's currency code is the store currency (case-insensitive). */
export const isStoreCurrency = (currency: unknown): boolean =>
    typeof currency === 'string' && currency.toUpperCase() === CURRENCY;
