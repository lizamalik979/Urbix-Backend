/** Sign-up verification codes: emailed to the address being registered. */

export const OTP_PURPOSES = ['register'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/** Where a code is sent. Only email: mobile (SMS) codes were removed. */
export const OTP_CHANNELS = ['email'] as const;
export type OtpChannel = (typeof OTP_CHANNELS)[number];
