import mongoose from 'mongoose';

/**
 * One pending "reset your password" link per account. Only a SHA-256 hash of the link's token is
 * stored (services/passwordReset.ts); MongoDB deletes the document once it expires.
 */
const passwordResetSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true, expires: 0 }
});

export const PasswordReset = mongoose.model('PasswordReset', passwordResetSchema);
