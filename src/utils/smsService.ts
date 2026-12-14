/**
 * Outgoing SMS for login codes.
 *
 * SMS_PROVIDER=twilio sends through Twilio (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM).
 * SMS_PROVIDER=console (the default outside production) prints the message to the server log, so the
 * OTP flow can be tested locally without an SMS account. Production refuses to start sending codes
 * until a real provider is configured.
 *
 * To add another gateway (e.g. MSG91, which Indian DLT rules often require), add a case to `send`.
 */

export class SmsNotConfiguredError extends Error {}

const provider = (): string =>
    (process.env.SMS_PROVIDER || (process.env.NODE_ENV === 'production' ? '' : 'console')).trim().toLowerCase();

export const isSmsConfigured = (): boolean => {
    switch (provider()) {
        case 'console':
            return process.env.NODE_ENV !== 'production';
        case 'twilio':
            return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM);
        default:
            return false;
    }
};

const sendWithTwilio = async (to: string, body: string): Promise<void> => {
    const sid = process.env.TWILIO_ACCOUNT_SID as string;
    const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: to, From: process.env.TWILIO_FROM as string, Body: body }),
        signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Twilio responded ${res.status}: ${detail.slice(0, 300)}`);
    }
};

/** Send `body` to an E.164 number. Throws SmsNotConfiguredError when no provider is set up. */
export const sendSms = async (to: string, body: string): Promise<void> => {
    if (!isSmsConfigured()) {
        throw new SmsNotConfiguredError('SMS sending is not configured');
    }
    switch (provider()) {
        case 'twilio':
            return sendWithTwilio(to, body);
        case 'console':
            console.log(`[sms:console] to ${to}: ${body}`);
            return;
    }
};
