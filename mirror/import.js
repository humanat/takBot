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

// The channel each game is in, for those whose channel still names them
function findChannels(log) {
  const channels = new Map();
  for (const { gameId, channelId } of findGames((err) => log(err.message))) {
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
// ids; with dryRun, "imported" has those that would be.
async function importHistory({
  store,
  dryRun = false,
  log = console.log,
  sleep = wait,
}) {
  const summary = { imported: [], ongoing: [], noResult: [], failed: [] };
  const channels = findChannels(log);
  const gameIds = recordedGames();
  let writes = 0;

  for (const [index, gameId] of gameIds.entries()) {
    if (index && index % 500 === 0) log(`${index} of ${gameIds.length}...`);
    const channel = channels.get(gameId);
    if (channel?.isOngoing) {
      summary.ongoing.push(gameId);
      continue;
    }
    try {
      const documents = buildGame({ gameId, ...source(channel?.channelId) });
      if (!documents) {
        summary.noResult.push(gameId);
        continue;
      }
      if (!dryRun) {
        if (writes++) await sleep(WRITE_INTERVAL);
        await store.importGame(gameId, documents);
      }
      summary.imported.push(gameId);
    } catch (err) {
      summary.failed.push({ gameId, reason: err.message });
    }
  }
  return summary;
}

module.exports = { importHistory };
