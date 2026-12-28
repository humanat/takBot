// The one-time import of the games takBot has already recorded. Only reads its
// files. Safe to run again: each game is written under its own id.
const fs = require("fs");
const path = require("path");
const { setTimeout: wait } = require("timers/promises");
const paths = require("../paths");
const { isGameOngoing } = require("../util");
const { buildGame } = require("./build");
const { discordFile, readDiscordFile, findGames } = require("./index");

// Between writes, for at most 20 a second
const WRITE_INTERVAL = 50;
// This many failed writes in a row, and it's the store that's failing
const MAX_FAILED_WRITES = 10;

// The channel each game is in, for those whose channel still names them
function findChannels(log) {
  const channels = new Map();
  const onError = (err, channelId) =>
    log(`Can't read the game of channel ${channelId}: ${err.message}`);
  for (const { gameId, channelId } of findGames(onError)) {
    const isOngoing = isGameOngoing({ channelId });
    if (isOngoing || !channels.has(gameId)) {
      channels.set(gameId, { channelId, isOngoing });
    }
  }
  return channels;
}

// What buildGame is told of the game's channel
function source(channelId) {
  if (!channelId) return { channelId: null, discord: null };
  const discord = readDiscordFile(discordFile(channelId));
  return {
    channelId,
    discord: discord && { ...discord, channelId, exists: true },
  };
}

function recordedGames() {
  return fs
    .readdirSync(path.join(paths.getRoot(), "ptn"))
    .filter((file) => file.endsWith(".ptn"))
    .map((file) => path.basename(file, ".ptn"))
    .sort();
}

// Ongoing games are left to the live mirror. The lists returned are of game
// ids; with dryRun, "imported" has those that would be. A failed write is
// marked "write" in "failed", and too many in a row set "aborted": the rest of
// the games weren't tried.
async function importHistory({
  store,
  dryRun = false,
  log = console.log,
  sleep = wait,
}) {
  const summary = {
    imported: [],
    ongoing: [],
    noResult: [],
    failed: [],
    aborted: false,
  };
  const channels = findChannels(log);
  const gameIds = recordedGames();
  let failedWrites = 0;
  let hasJustWritten = false;

  for (const [index, gameId] of gameIds.entries()) {
    if (index && index % 500 === 0) log(`${index} of ${gameIds.length}...`);
    const channel = channels.get(gameId);
    if (channel?.isOngoing) {
      summary.ongoing.push(gameId);
      continue;
    }
    // Before the game is read, so that what's written is as fresh as can be
    if (hasJustWritten) {
      await sleep(WRITE_INTERVAL);
      hasJustWritten = false;
    }

    let documents;
    try {
      documents = buildGame({ gameId, ...source(channel?.channelId) });
    } catch (err) {
      summary.failed.push({ gameId, reason: err.message });
      continue;
    }
    if (!documents) {
      summary.noResult.push(gameId);
      continue;
    }

    if (!dryRun) {
      hasJustWritten = true;
      try {
        await store.importGame(gameId, documents);
        failedWrites = 0;
      } catch (err) {
        log(`Couldn't write ${gameId}: ${err.message}`);
        summary.failed.push({ gameId, reason: err.message, write: true });
        if (++failedWrites < MAX_FAILED_WRITES) continue;
        summary.aborted = true;
        break;
      }
    }
    summary.imported.push(gameId);
  }
  return summary;
}

module.exports = { importHistory };
