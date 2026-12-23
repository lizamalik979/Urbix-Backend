// Must be the first import: ESM hoists imports, so env vars have to be loaded
// before any module (e.g. the Razorpay client in order.controller) reads them.
import "dotenv/config";
import { app } from "./app.js";
import { pingDb } from "./db/pool.js";
import { migrateDatabase } from "./db/migrate.js";
import { deleteExpiredRows } from "./services/expiredRows.js";
import { runPaymentJobs } from "./services/paymentJobs.js";
import { logger } from "./utils/logger.js";
import { runBackfills } from "./services/backfills.js";
import { isMediaStorageConfigured } from "./utils/mediaStorage.js";
import { isMailConfigured } from "./utils/mailService.js";


const REQUIRED_ENV = ["DATABASE_URL", "JWT_TOKEN_SECRET", "ADMIN_JWT_SECRET"];
const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`Missing required environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

// Email moderation links must point at this API's public address; it can't be taken from incoming
// requests safely (a forged Host header would send the link, and its token, elsewhere)
if (process.env.NODE_ENV === "production" && !process.env.BACKEND_URL) {
  console.warn("[config] BACKEND_URL is not set: review approval emails will link to http://localhost:4000");
}

// Without a dedicated key, 2FA secrets are encrypted with a key derived from JWT_TOKEN_SECRET; old keys
// stay readable (see utils/secretBox.ts), but a database dump plus that one secret exposes them
if (process.env.NODE_ENV === "production" && !process.env.TWO_FACTOR_ENCRYPTION_KEY) {
  console.warn("[config] TWO_FACTOR_ENCRYPTION_KEY is not set: 2FA secrets are encrypted with a key derived from JWT_TOKEN_SECRET");
}

// Password reset links and review moderation links are only sent through a real mail account in production
if (process.env.NODE_ENV === "production" && !isMailConfigured()) {
  console.warn("[config] SMTP_* / GMAIL_* not set: emails (password resets, review moderation, sign-up codes) can't be sent");
}

if (!isMediaStorageConfigured()) {
  console.warn("[config] FTP_HOST / FTP_USER / FTP_PASSWORD / MEDIA_PUBLIC_URL not set: product image uploads are disabled");
}

const port = process.env.PORT || 4000;

/**
 * MySQL: check the connection and apply pending migrations (Hostinger's Node apps have no release step; a
 * named lock keeps concurrent starts from migrating twice).
 */
const connectDatabases = async (): Promise<void> => {
  const version = await pingDb();
  await migrateDatabase();
  console.log(`\n MySQL connected (${version}), schema up to date`);
};

// One-off upgrades of older records (idempotent, cheap once done); never blocks requests
const startBackfills = () => {
  runBackfills().catch((err) => console.error("[backfill] failed:", err.message));
};

// On Vercel the platform invokes the exported app per request; elsewhere run a long-lived server.
if (process.env.VERCEL) {
  connectDatabases()
    .then(startBackfills)
    .catch((err) => console.error("Database connection failed:", err.message));
} else {
  connectDatabases()
    .then(() => {
      app.listen(port, () => {
        console.log(`Server running on port ${port}`);
      });
      // Reconcile open Razorpay payments, then cancel unpaid online orders past their payment window.
      // Every instance runs the timer; the job locks make sure only one of them does the work each time.
      // (On Vercel, schedule GET /api/v1/order/maintenance/release-expired with CRON_SECRET instead.)
      const runJobs = () => runPaymentJobs().catch((err: unknown) => logger.error("jobs.failed", { err }));
      setInterval(runJobs, 5 * 60 * 1000).unref();
      runJobs();
      startBackfills();
      // Expired codes, reset links, logged-out tokens and rate-limit counters (MongoDB's TTL indexes did this)
      const cleanExpired = () => deleteExpiredRows().catch((err: unknown) => logger.error("expired-rows.failed", { err }));
      setInterval(cleanExpired, 60 * 60 * 1000).unref();
      cleanExpired();
    })
    .catch((err) => {
      console.error("Database connection failed:", err.message);
      process.exit(1);
    });
}

export default app;
