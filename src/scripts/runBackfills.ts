// Run the one-off data upgrades by hand (they also run automatically when the server starts).
// Usage: npm run build && npm run backfill
import "dotenv/config";
import mongoose from "mongoose";
import { connectDB } from "../db/MongoDB.js";
import { runBackfills } from "../services/backfills.js";

const main = async () => {
  await connectDB();
  await runBackfills();
  await mongoose.disconnect();
  console.log("[backfill] done");
};

main().catch((err) => {
  console.error("[backfill] failed:", err);
  process.exit(1);
});
