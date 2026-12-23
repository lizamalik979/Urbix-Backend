// Run the one-off data upgrades by hand (they also run automatically when the server starts).
// Usage: npm run build && npm run backfill
import "dotenv/config";
import { closeDb, pingDb } from "../db/pool.js";
import { runBackfills } from "../services/backfills.js";

const main = async () => {
  // Fail fast with one clear message when the database can't be reached
  await pingDb();
  await runBackfills();
  console.log("[backfill] done");
};

main()
  .catch((err) => {
    console.error("[backfill] failed:", err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
