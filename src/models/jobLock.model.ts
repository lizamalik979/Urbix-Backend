import mongoose, { type HydratedDocumentFromSchema } from 'mongoose';

/**
 * Lease locks for background jobs (payment reconciliation, reservation expiry), so that when several
 * server instances run the same schedule only one of them runs a given job at a time.
 *
 * One document per job name (_id). A lock is held while `lockedUntil` is in the future; a holder that
 * crashes simply lets its lease run out. See services/jobLock.ts.
 */
const jobLockSchema = new mongoose.Schema(
    {
        _id: { type: String, required: true },
        owner: { type: String, required: true },
        lockedUntil: { type: Date, required: true },
        acquiredAt: { type: Date, required: true }
    },
    { versionKey: false }
);

export const JobLock = mongoose.model('JobLock', jobLockSchema);
export type JobLockDocument = HydratedDocumentFromSchema<typeof jobLockSchema>;
