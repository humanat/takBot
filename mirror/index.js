// Mirrors takBot's games into Firestore, in the background: each change, and
// on startup everything there is. A job only names a game; what's written is
// read from takBot's files when the job runs, so a late job writes the latest
// state rather than an old one. Also listens for the requests PTN Ninja makes.
const fs = require("fs");
const path = require("path");
const { setImmediate: nextTurn } = require("timers/promises");
const { gameEvents } = require("../events");
const paths = require("../paths");
const { getGameData, setLiveLink } = require("../util");
const { buildGame, isHiddenWhileOngoing } = require("./build");
const { loadConfig } = require("./config");
const profiles = require("./profiles");
const { createQueue } = require("./queue");
const { createHandler } = require("./requests");
const { openStore } = require("./store");

const DAY_MS = 24 * 60 * 60e3;
// How long a finished request is kept, for the browser that made it
const KEPT_MS = 3 * DAY_MS;
const RELISTEN_MS = 60e3;

function readDiscordFile(file) {
  try {
    const { guildId, parentId } = JSON.parse(fs.readFileSync(file, "utf8"));
    return guildId ? { guildId, parentId } : null;
  } catch {
    // Absent or damaged: it's fetched again
    return null;
  }
}

const discordFile = (channelId) =>
  path.join(paths.channelDir(channelId), "meta", "discord.json");

// The channel's guild and parent, from its folder or else from Discord. null
// when the channel can't be fetched, isn't in a guild or has no folder.
async function resolveDiscord(client, channelId, onError = console.error) {
  const file = discordFile(channelId);
  const saved = readDiscordFile(file);
  if (saved) return saved;

  let channel;
  try {
    channel = await client.channels.fetch(channelId);
  } catch (err) {
    onError(err);
    return null;
  }
  if (!channel?.guildId) return null;
  const discord = {
    guildId: channel.guildId,
    parentId: channel.parentId ?? null,
  };

  try {
    // Never makes the folder: it may have been deleted during the fetch
    fs.writeFileSync(file, JSON.stringify(discord));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    onError(err);
  }
  return discord;
}

// Bring one game's documents up to date with takBot's files. Rejects only
// when the store does, so that only that is retried.
async function syncGame(
  { store, config, client, onError = console.error },
  { channelId, gameId },
) {
  const isChannelGone = () => !fs.existsSync(paths.channelDir(channelId));
  if (!fs.existsSync(paths.ptnFile(gameId))) {
    await store.deleteGame(gameId);
    // The channel's earlier games are kept, though it's gone
    if (isChannelGone()) await store.markChannelGone(channelId);
    return;
  }

  function build(source) {
    try {
      return buildGame({ gameId, ...source });
    } catch (err) {
      // Trying again won't make the file readable; its next change might
      onError(err);
      return null;
    }
  }

  if (isChannelGone()) {
    // Its ending may not have been written before the channel was deleted
    const documents = build({ channelId: null, discord: null });
    if (documents) await store.writeGameKeepingPlayers(gameId, documents);
    await store.markChannelGone(channelId);
    return;
  }

  const discord = await resolveDiscord(client, channelId, onError);
  if (!discord || !Object.hasOwn(config.guilds, discord.guildId)) return;
  // Read only now, as a rematch may have started during the fetch
  const gameData = getGameData({ channelId });
  const currentId = gameData?.gameId;
  if (!currentId) return;

  const documents = build({
    channelId,
    discord: { ...discord, channelId, exists: true },
  });
  if (!documents) return;
  if (currentId === gameId) {
    await store.writeGame(gameId, documents);
  } else {
    // A rematch has given the channel to a newer game, so this one has ended
    await store.writeGameKeepingPlayers(gameId, documents);
  }
  // Deleted during the write, the channel may have been marked gone before
  // this game said that it exists
  if (isChannelGone()) await store.markChannelGone(channelId);
  // After a rematch, the players are the newer game's to write
  if (currentId === gameId) {
    await profiles.sync({ store, client, onError }, gameData);
  }
}

// A job for every game a channel has
function findGames(onError) {
  const dataDir = path.join(paths.getRoot(), "data");
  let channelIds;
  try {
    channelIds = fs.readdirSync(dataDir);
  } catch (err) {
    if (err.code !== "ENOENT") onError(err);
    return [];
  }

  const jobs = [];
  for (const channelId of channelIds) {
    try {
      const file = path.join(dataDir, channelId, "meta", "game.json");
      const gameId = JSON.parse(fs.readFileSync(file, "utf8"))?.gameId;
      if (gameId) jobs.push({ channelId, gameId });
    } catch (err) {
      if (!["ENOENT", "ENOTDIR"].includes(err.code)) onError(err, channelId);
    }
  }
  return jobs;
}

// Where the app shows a channel's current game as it's played, or "" if it
// doesn't: its guild isn't mirrored, or it's hidden
function appLink(config, channelId, gameId) {
  const discord = readDiscordFile(discordFile(channelId));
  if (!discord || !Object.hasOwn(config.guilds, discord.guildId)) return "";
  const gameData = getGameData({ channelId });
  if (gameData?.gameId !== gameId || isHiddenWhileOngoing(gameData)) return "";
  return `${config.appUrl}/g/${gameId}`;
}

// The running mirror's channel lookup
let lookUpChannel = null;

// Learn a new channel's guild ahead of its first change being mirrored, so its
// first post can link to the game. Does nothing when there's no mirror.
async function prepareChannel(channelId) {
  await lookUpChannel?.(channelId);
}

// Carries out the requests PTN Ninja makes, and tidies the old ones away.
// Nothing here throws or is waited for, so the mirroring goes on without it.
function listen({
  store,
  config,
  client,
  onError,
  setTimeout = global.setTimeout,
}) {
  let isStopped = false;
  let stopWatching = null;
  let relistenTimer;
  let tidyTimer;
  // What idle() waits for
  const busy = new Set();

  function report(err) {
    try {
      onError(err);
    } catch {
      // Nowhere left to report it
    }
  }

  function track(promise) {
    const tracked = promise.catch(report).finally(() => busy.delete(tracked));
    busy.add(tracked);
  }

  function later(callback, ms) {
    const timer = setTimeout(callback, ms);
    // Waiting is no reason to keep the process alive
    timer?.unref?.();
    return timer;
  }

  const handle = createHandler({ store, config, client, onError });

  function watch() {
    if (isStopped) return;
    function retry(err) {
      report(err);
      relistenTimer = later(watch, RELISTEN_MS);
    }
    try {
      stopWatching = store.watchRequests((request) => {
        if (!isStopped) track(handle(request));
      }, retry);
    } catch (err) {
      retry(err);
    }
  }

  // A request found being handled was cut off by a restart. It may have been
  // carried out, so it is never run again.
  async function rejectInterrupted() {
    const ids = await store.interruptedRequests();
    for (const id of ids) {
      await store
        .finishRequest(id, { status: "rejected", reason: "Interrupted" })
        .catch(report);
    }
  }

  function tidy() {
    if (isStopped) return;
    tidyTimer = later(tidy, DAY_MS);
    const cutoff = new Date(Date.now() - KEPT_MS);
    track((async () => store.deleteRequestsBefore(cutoff))());
  }

  // Listening only afterwards, so that none of its own are taken for
  // interrupted ones
  track(rejectInterrupted().finally(watch));
  tidy();

  return {
    // Requests already claimed are finished; the rest stay pending
    stop() {
      isStopped = true;
      handle.stop();
      clearTimeout(relistenTimer);
      clearTimeout(tidyTimer);
      stopWatching?.();
    },
    // Resolves once the start's upkeep is done and every request delivered so
    // far is answered
    async idle() {
      while (busy.size) await Promise.all(busy);
    },
  };
}

// Start mirroring, and listening for requests unless they're off. null, with
// nothing started, when there's no config or it can't be used. log, onError and
// setTimeout are for tests.
function start(
  client,
  {
    config,
    store,
    log = console.log,
    onError = console.error,
    setTimeout,
  } = {},
) {
  try {
    if (config === undefined) config = loadConfig();
    if (!config) return null;
    store = store || openStore(config);
  } catch (err) {
    onError(err);
    return null;
  }
  log(`Mirroring to ${store.collection}`);

  let isStopped = false;
  const queue = createQueue({
    async run(job) {
      // Leaves the Discord action that made the change to go on first
      await nextTurn();
      if (isStopped) return;
      await syncGame({ store, config, client, onError }, job);
    },
    setTimeout,
    onError,
  });

  // The games pushed so far, until catchUp is done with them
  let pushed = new Set();

  function push({ channelId, gameId }) {
    // The oldest games have no ID, and so no PTN file
    if (!gameId) return;
    pushed?.add(gameId);
    queue.push(gameId, { channelId, gameId });
  }

  // A game that was cancelled, deleted or rematched may have lost its last job
  // to a restart. No channel names it any more, but it's stored as ongoing.
  // Another server's game may be another bot's, whose files aren't here.
  async function catchUp() {
    try {
      const games = await store.ongoingGames();
      if (isStopped) return;
      games
        .filter(({ guildId }) => Object.hasOwn(config.guilds, guildId))
        .filter(({ gameId }) => !pushed.has(gameId))
        .forEach(push);
    } catch (err) {
      onError(err);
    } finally {
      pushed = null;
    }
  }

  lookUpChannel = (channelId) => resolveDiscord(client, channelId, onError);
  if (config.appUrl) {
    setLiveLink((channelId, gameId) => appLink(config, channelId, gameId));
  }
  gameEvents.on("changed", push);
  findGames(onError).forEach(push);
  const caughtUp = catchUp().catch(() => {
    // onError threw, so there's nowhere left to report it
  });
  const requests =
    config.requests !== false
      ? listen({ store, config, client, onError, setTimeout })
      : null;

  return {
    // Writes already under way finish; nothing else is written or retried
    stop() {
      isStopped = true;
      requests?.stop();
      gameEvents.off("changed", push);
      lookUpChannel = null;
      setLiveLink(null);
    },
    // Resolves once the start's catching up, every request being handled and
    // every job are done
    async idle() {
      await caughtUp;
      // Before the jobs, as a request's action adds to them
      await requests?.idle();
      await queue.idle();
    },
  };
}

module.exports = {
  discordFile,
  readDiscordFile,
  findGames,
  resolveDiscord,
  syncGame,
  prepareChannel,
  start,
};
