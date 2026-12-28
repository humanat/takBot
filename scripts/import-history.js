// Writes the games takBot has already recorded to Firestore, as finished games:
// node scripts/import-history.js [--dry-run]
const { loadConfig } = require("../mirror/config");
const { importHistory } = require("../mirror/import");
const { openStore } = require("../mirror/store");

async function main(args) {
  // A mistyped --dry-run must not import
  const unknown = args.find((arg) => arg !== "--dry-run");
  if (unknown) throw new Error(`Unknown argument: ${unknown}`);
  const dryRun = args.includes("--dry-run");

  const config = loadConfig();
  if (!config) throw new Error("No mirror.json, so there's nowhere to import.");
  const store = openStore(config);
  const summary = await importHistory({ store, dryRun });

  console.log(dryRun ? "Dry run: nothing was written." : "Done.");
  console.log(`Collection: ${store.collection}`);
  console.log(
    `${dryRun ? "To import" : "Imported"}: ${summary.imported.length}`,
  );
  console.log(`Ongoing, skipped: ${summary.ongoing.length}`);
  console.log(`No result, skipped: ${summary.noResult.length}`);
  console.log(`Failed: ${summary.failed.length}`);
  for (const { gameId, reason } of summary.failed) {
    console.log(`  ${gameId}: ${reason}`);
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
