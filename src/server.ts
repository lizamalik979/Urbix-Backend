// Must be the first import: ESM hoists imports, so env vars have to be loaded
// before any module (e.g. the Razorpay client in order.controller) reads them.
import "dotenv/config";
import { app } from "./app.js";
import { connectDB } from "./db/MongoDB.js";
import mongoose from "mongoose";
import { runPaymentJobs } from "./services/paymentJobs.js";
import { logger } from "./utils/logger.js";
import { runBackfills } from "./services/backfills.js";
import { isMediaStorageConfigured } from "./utils/mediaStorage.js";
import { isMailConfigured } from "./utils/mailService.js";
import { assistantConfig, assistantUnavailableReason } from "./services/assistant/config.js";
import { runEmbeddingSync } from "./services/assistant/embeddingSync.js";

// Ignore filter keys that aren't in the schema instead of passing them to MongoDB
mongoose.set("strictQuery", true);

const REQUIRED_ENV = ["MONGODB_URI", "JWT_TOKEN_SECRET", "ADMIN_JWT_SECRET"];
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

const assistantOff = assistantUnavailableReason();
if (assistantOff) {
  console.warn(`[config] ${assistantOff}: the shopping assistant (/api/v1/assistant) is switched off`);
}

const port = process.env.PORT || 4000;

// One-off upgrades of older records (idempotent, cheap once done); never blocks requests
const startBackfills = () => {
  runBackfills().catch((err) => console.error("[backfill] failed:", err.message));
};

// On Vercel the platform invokes the exported app per request; elsewhere run a long-lived server.
if (process.env.VERCEL) {
  connectDB()
    .then(startBackfills)
    .catch((err) => console.error("MongoDB connection failed:", err.message));
} else {
  connectDB()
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
      // Shopping assistant: re-embed changed products for meaning-based search (job-locked like the above)
      const embedMinutes = Number(process.env.ASSISTANT_EMBED_SYNC_MINUTES ?? 30);
      if (!assistantOff && assistantConfig.vectorSearch && embedMinutes > 0) {
        setInterval(runEmbeddingSync, embedMinutes * 60 * 1000).unref();
      }
    })
    .catch((err) => {
      console.error("MongoDB connection failed:", err.message);
      process.exit(1);
    });
}

export default app;
