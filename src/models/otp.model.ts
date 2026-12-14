import mongoose from 'mongoose';

export const OTP_PURPOSES = ['login', 'register'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/** Where a code is sent: an SMS to a mobile number, or an email. */
export const OTP_CHANNELS = ['mobile', 'email'] as const;
export type OtpChannel = (typeof OTP_CHANNELS)[number];

/**
 * One pending code per recipient and purpose. `target` is the E.164 mobile number (SMS codes) or the
 * lowercase email address (email codes); the two can never collide. Only a keyed hash of the code is
 * stored (services/otp.ts); MongoDB deletes the document once it expires.
 * (Older versions keyed codes on a `mobile` field; services/backfills.ts removes those and their index.)
 */
const otpSchema = new mongoose.Schema({
    target: { type: String, required: true },
    channel: { type: String, enum: OTP_CHANNELS, required: true },
    purpose: { type: String, enum: OTP_PURPOSES, required: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    // When the current code was sent; resends are refused until the cooldown has passed
    sentAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true, expires: 0 }
});

otpSchema.index({ target: 1, purpose: 1 }, { unique: true });

export const Otp = mongoose.model('Otp', otpSchema);
