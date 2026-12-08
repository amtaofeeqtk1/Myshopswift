// One-off / repeatable: gives every existing customer a Clubcard. The server also
// does this automatically on start-up and lazily on first view, so running this
// is optional — it exists so you can preview and run it deliberately.
//
//   node migrate-clubcards.js --dry-run   # count only, changes nothing
//   node migrate-clubcards.js             # create missing cards
//
// Safe to repeat: existing cards are never changed, and reward tables are never
// read or written, so balances and history stay exactly as they are.
require("dotenv").config();
const { Pool } = require("pg");
const createClubcard = require("./clubcard");
const createRewards = require("./rewards");

(async () => {
  const dryRun = process.argv.includes("--dry-run");
  const db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  try {
    const clubcard = createClubcard({ db, rewards: createRewards(db) });
    const schema = await clubcard.ensureSchema();
    if (!schema.ok) { console.error("Schema setup failed:", schema.error); process.exitCode = 1; return; }
    const stats = await clubcard.backfillMissing({ dryRun });
    console.log(dryRun
      ? `Dry run: ${stats.missing} customer(s) currently have no Clubcard. Nothing was changed.`
      : `Done: ${stats.created} Clubcard(s) created (${stats.missing} were missing, ${stats.failed} failed).`);
    if (stats.failed) process.exitCode = 1;
  } finally { await db.end(); }
})().catch(e => { console.error(e.message); process.exit(1); });
