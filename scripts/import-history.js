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
  console.log(`Importing to ${store.collection}`);
  const summary = await importHistory({ store, dryRun });

  const writes = summary.failed.filter(({ write }) => write);
  const unreadable = summary.failed.filter(({ write }) => !write);
  if (summary.aborted) {
    console.log("Stopped early. These counts are of the games tried.");
  } else {
    console.log(dryRun ? "Dry run: nothing was written." : "Done.");
  }
  console.log(`Collection: ${store.collection}`);
  console.log(
    `${dryRun ? "To import" : "Imported"}: ${summary.imported.length}`,
  );
  console.log(`Ongoing, skipped: ${summary.ongoing.length}`);
  console.log(`No result, skipped: ${summary.noResult.length}`);
  printFailed("Unreadable files", unreadable);
  printFailed("Failed writes", writes);

  if (summary.aborted) {
    console.error(
      "Writes kept failing, so the import stopped: check the store. " +
        "Running it again is safe.",
    );
  }
  if (writes.length) process.exitCode = 1;
}

function printFailed(label, failed) {
  console.log(`${label}: ${failed.length}`);
  for (const { gameId, reason } of failed) {
    console.log(`  ${gameId}: ${reason}`);
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
