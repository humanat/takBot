// Mirrors takBot's games into Firestore, in the background: each change, and
// on startup everything there is. A job only names a game; what's written is
// read from takBot's files when the job runs, so a late job writes the latest
// state rather than an old one. Also mirrors the open games ("seeks") and the
// chat of games' channels, and listens for the requests PTN Ninja makes.
const fs = require("fs");
const path = require("path");
const { setImmediate: nextTurn } = require("timers/promises");
const { Events } = require("discord.js");
const { gameEvents } = require("../events");
const paths = require("../paths");
const seeks = require("../seeks");
const {
  getGameData,
  isGameOngoing,
  setAppUrl,
  setLiveLink,
} = require("../util");
const { buildGame, isHiddenWhileOngoing } = require("./build");
const { openBucket } = require("./bucket");
const { createChat } = require("./chat");
const { loadConfig } = require("./config");
const { discordFile, readDiscordFile, resolveDiscord } = require("./discord");
const { createImages } = require("./images");
const profiles = require("./profiles");
const { createQueue } = require("./queue");
const { createHandler, GAME_PARAMS } = require("./requests");
const { openStore } = require("./store");

const DAY_MS = 24 * 60 * 60e3;
// How long a finished request is kept, for the browser that made it
const KEPT_MS = 3 * DAY_MS;
const RELISTEN_MS = 60e3;
// How long a joined seek is kept, for its poster's PTN Ninja to say who joined
const JOINED_SEEK_MS = 60 * 60e3;

// Bring one game's documents up to date with takBot's files. Rejects only
// when the store does, so that only that is retried. onMovedOn is told when the
// game written is no longer its channel's. images is null when none are kept.
async function syncGame(
  { store, config, client, images, onError = console.error, onMovedOn },
  { channelId, gameId },
) {
  const isChannelGone = () => !fs.existsSync(paths.channelDir(channelId));
  if (!fs.existsSync(paths.ptnFile(gameId))) {
    await store.deleteGame(gameId);
    images?.removeGame(gameId);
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
  try {
    if (currentId === gameId) {
      await store.writeGame(gameId, documents);
    } else {
      // A rematch has given the channel to a newer game, so this one has ended
      await store.writeGameKeepingPlayers(gameId, documents);
    }
  } finally {
    // What was just written may not say which game came next: a rematch during
    // the write can have been marked before it landed
    const nextId = getGameData({ channelId })?.gameId;
    if (nextId && nextId !== gameId) onMovedOn?.(channelId);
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

// Whether a seek is one to show in PTN Ninja: one that everyone in a mirrored
// server can see, and whose game wouldn't be hidden
function isSeekMirrored(config, seek) {
  return (
    Object.hasOwn(config.guilds, seek.guildId) &&
    !!seek.isPublic &&
    !seek.params.blind
  );
}

function seekDocument(seek) {
  return {
    discordId: seek.posterId,
    name: seek.posterName,
    avatar: seek.posterAvatar,
    guildId: seek.guildId,
    channelId: seek.channelId,
    messageId: seek.messageId,
    params: Object.fromEntries(
      Object.entries(seek.params).filter(([key]) => GAME_PARAMS.includes(key)),
    ),
    status: "open",
    createdAt: new Date(seek.createdAt),
    expiresAt: new Date(seek.expiresAt),
  };
}

// Mirrors the open games. A job carries its document, or null to delete it, as
// takBot forgets a seek once it's joined; a newer job takes an older's place.
function mirrorSeeks({
  store,
  config,
  queue,
  onError,
  setTimeout = global.setTimeout,
}) {
  let isStopped = false;
  let tidyTimer;
  // The seeks that changed since the start, until it has matched up the rest
  let changedIds = new Set();
  // What idle() waits for
  const busy = new Set();

  function push(seekId, document) {
    queue.push(`seek:${seekId}`, { seekId, document });
  }

  function changed({ seek, kind }) {
    changedIds?.add(seek.id);
    if (kind !== "posted" && kind !== "joined") return push(seek.id, null);
    if (!isSeekMirrored(config, seek)) return;
    const document = seekDocument(seek);
    if (kind === "joined") {
      Object.assign(document, {
        status: "joined",
        gameId: seek.gameId,
        joinedName: seek.joinedName,
        joinedAt: new Date(),
      });
    }
    push(seek.id, document);
  }

  function report(err) {
    try {
      onError(err);
    } catch {
      // Nowhere left to report it
    }
  }

  function track(work) {
    const tracked = work()
      .catch(report)
      .finally(() => busy.delete(tracked));
    busy.add(tracked);
  }

  function tidy() {
    if (isStopped) return;
    tidyTimer = setTimeout(tidy, JOINED_SEEK_MS);
    // Waiting is no reason to keep the process alive
    tidyTimer?.unref?.();
    const cutoff = new Date(Date.now() - JOINED_SEEK_MS);
    track(async () => store.deleteSeeksJoinedBefore(cutoff));
  }

  // Write the seeks open now, and delete those stored as open that aren't: one
  // may have gone while takBot wasn't running, or before its delete landed
  async function catchUp() {
    const open = seeks
      .all()
      .filter((seek) => seek.expiresAt > Date.now())
      .filter((seek) => isSeekMirrored(config, seek));
    open.forEach((seek) => push(seek.id, seekDocument(seek)));
    const openIds = new Set(open.map(({ id }) => id));
    try {
      // Another server's seek may be another bot's, which isn't on this disk
      const stored = await store.seekIds({
        status: "open",
        guildIds: Object.keys(config.guilds),
      });
      if (isStopped) return;
      stored
        .filter((id) => !openIds.has(id) && !changedIds.has(id))
        .forEach((id) => push(id, null));
    } finally {
      changedIds = null;
    }
  }

  gameEvents.on("seek", changed);
  track(catchUp);
  tidy();

  return {
    stop() {
      isStopped = true;
      clearTimeout(tidyTimer);
      gameEvents.off("seek", changed);
    },
    async idle() {
      while (busy.size) await Promise.all(busy);
    },
  };
}

// Carries out the requests PTN Ninja makes, and tidies the old ones away.
// Nothing here throws or is waited for, so the mirroring goes on without it.
function listen({
  store,
  config,
  client,
  chat,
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

  const handle = createHandler({ store, config, client, chat, onError });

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
// nothing started, when there's no config or it can't be used. openBucket, log,
// onError and setTimeout are for tests.
function start(
  client,
  {
    config,
    store,
    openBucket: open = openBucket,
    log = console.log,
    onError = console.error,
    setTimeout,
  } = {},
) {
  try {
    if (config === undefined) config = loadConfig();
    if (!config) return null;
    // Not part of the mirroring, so set even if there's no store to be had
    seeks.setPingRole(config.seekPingRole ?? null);
    store = store || openStore(config);
  } catch (err) {
    onError(err);
    return null;
  }
  log(`Mirroring to ${store.collection}`);

  const bucket = config.chat !== false ? open(config) : null;
  // Said at the start, since nothing else shows whether images are copied
  if (bucket) log(`Copying chat images to ${config.storageBucket}`);
  const images = bucket
    ? createImages({
        store,
        bucket,
        prefix: config.collectionPrefix,
        onError,
        setTimeout,
      })
    : null;

  let isStopped = false;
  const queue = createQueue({
    async run(job) {
      // Leaves the Discord action that made the change to go on first
      await nextTurn();
      if (isStopped) return;
      if (job.isNext) return markNext(job.channelId);
      if (job.seekId) {
        return job.document
          ? store.writeSeek(job.seekId, job.document)
          : store.deleteSeek(job.seekId);
      }
      await syncGame(
        { store, config, client, images, onError, onMovedOn },
        job,
      );
    },
    setTimeout,
    onError,
  });

  // Marks the games before the channel's current one, which is read now: the
  // change that asked for this may have named an earlier one. Not while that
  // one is hidden, as there'd be nothing to go on to; its end asks again. Nor
  // for a cancelled game, which the channel still names.
  async function markNext(channelId) {
    const gameData = getGameData({ channelId });
    if (!gameData?.gameId) return;
    if (!fs.existsSync(paths.ptnFile(gameData.gameId))) return;
    const isOngoing = isGameOngoing({ channelId });
    if (isOngoing && isHiddenWhileOngoing(gameData)) return;
    await store.setNextGame(channelId, gameData.gameId);
  }

  function onMovedOn(channelId) {
    queue.push(`next:${channelId}`, { channelId, isNext: true });
  }

  // The games pushed so far, until catchUp is done with them
  let pushed = new Set();

  function push({ channelId, gameId }) {
    // The oldest games have no ID, and so no PTN file
    if (!gameId) return;
    pushed?.add(gameId);
    queue.push(gameId, { channelId, gameId });
  }

  function changed(change) {
    push(change);
    if (["start", "rematch", "end"].includes(change.kind)) {
      onMovedOn(change.channelId);
    }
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
  setAppUrl(config.appUrl);
  if (config.appUrl) {
    setLiveLink((channelId, gameId) => appLink(config, channelId, gameId));
  }
  const chat =
    config.chat !== false
      ? createChat({ store, config, client, images, onError, setTimeout })
      : null;
  const listeners = chat
    ? [
        [Events.MessageCreate, chat.onCreate],
        [Events.MessageUpdate, chat.onUpdate],
        [Events.MessageDelete, chat.onDelete],
        [Events.MessageBulkDelete, chat.onBulkDelete],
      ]
    : [];
  listeners.forEach(([event, listener]) => client.on(event, listener));
  gameEvents.on("changed", changed);
  const games = findGames(onError);
  games.forEach(push);
  // For a game that took over while takBot wasn't running to mark it
  games.forEach(({ channelId }) => onMovedOn(channelId));
  const chatCaughtUp = chat
    ?.catchUp(games.map(({ channelId }) => channelId))
    .catch(() => {
      // onError threw, so there's nowhere left to report it
    });
  const caughtUp = catchUp().catch(() => {
    // onError threw, so there's nowhere left to report it
  });
  const openGames =
    config.seeks !== false
      ? mirrorSeeks({ store, config, queue, onError, setTimeout })
      : null;
  const requests =
    config.requests !== false
      ? listen({ store, config, client, chat, onError, setTimeout })
      : null;

  return {
    chat,
    // Writes already under way finish; nothing else is written or retried
    stop() {
      isStopped = true;
      requests?.stop();
      openGames?.stop();
      chat?.stop();
      listeners.forEach(([event, listener]) => client.off(event, listener));
      gameEvents.off("changed", changed);
      lookUpChannel = null;
      setLiveLink(null);
      setAppUrl(null);
      seeks.setPingRole(null);
    },
    // Resolves once the start's catching up, every request being handled and
    // every job are done
    async idle() {
      await caughtUp;
      // Before the jobs, as a request's action adds to them
      await requests?.idle();
      await openGames?.idle();
      await queue.idle();
      await chatCaughtUp;
      await chat?.idle();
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
