import mongoose, { type HydratedDocumentFromSchema } from 'mongoose';

// Hit counters for the MongoDB rate-limit store (utils/mongoRateLimitStore.ts); rows expire at resetTime
const rateLimitSchema = new mongoose.Schema({
    _id: { type: String },
    hits: { type: Number, default: 0 },
    resetTime: { type: Date, required: true, expires: 0 }
}, { versionKey: false });

export const RateLimitHit = mongoose.model('RateLimitHit', rateLimitSchema);
export type RateLimitHitDocument = HydratedDocumentFromSchema<typeof rateLimitSchema>;

/** Raw shape of a counter row as stored in MongoDB (used with the native driver). */
export interface RateLimitHitRow {
    _id: string;
    hits: number;
    resetTime: Date;
}
