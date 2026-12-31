// Carries out the requests PTN Ninja writes for a Discord-connected player,
// each as that player would in the game's thread. A request is written by the
// player's own browser, so nothing in it is trusted until checked here; who is
// a player, whose turn it is and what is legal are the commands' to decide,
// and who may join or cancel an open game ("seek") is the seeks module's.
const fs = require("fs");
const { PermissionFlagsBits } = require("discord.js");
const util = require("../util");
const paths = require("../paths");
const seeks = require("../seeks");
const { gameEvents } = require("../events");
const { createRemoteMessage, runRemote } = require("../remote");
const { startGame } = require("../commands/tak");
const undo = require("../commands/undo");
const draw = require("../commands/draw");
const resign = require("../commands/resign");
const rematch = require("../commands/rematch");
const { parsePtn } = require("./ptn");
const { postAs, textChannelOf } = require("./webhook");

const MAX_AGE_MS = 5 * 60e3;
const FAILED = "Something went wrong.";
// Of one Discord account
const MAX_IN_FLIGHT = 5;
const NEW_GAME_GAP_MS = 30e3;
const MAX_CHATS = 5;
const CHAT_WINDOW_MS = 15e3;
const TOO_MANY = "Too many requests at once. Try again in a moment.";
const TOO_FAST = "You're starting games too quickly. Try again in a moment.";
// Of all of them: how many are being claimed, checked or carried out at once
const MAX_AT_ONCE = 8;
// Discord's answers that something isn't there or isn't takBot's to see:
// unknown channel, unknown member, unknown user, missing access
const NOT_THERE = [10003, 10007, 10013, 50001];
// Its comments go into the PTN and the mirrored game, which a browser could
// otherwise grow without bound
const MAX_PLY_LENGTH = 500;
// Of a chat message, what Discord takes
const MAX_TEXT_LENGTH = 2000;
const SLOW_DOWN = "Slow down";
const NO_CHAT = "Chat unavailable";
const NOT_ALLOWED = "Not allowed to post";
const NO_SEEK = "Seek unavailable";
const MAX_SEEK_ID_LENGTH = 64;
// The types that act in a game's channel, and so are held to what the member
// could do there. Giving up is not among them: it's open to any player.
const HELD_IN_CHANNEL = ["move", "undo", "draw", "rematch", "newGame", "chat"];
// Of those, the ones that are a message typed there; the rest are commands
const AS_MESSAGE = ["move", "chat"];
// The types made about a seek rather than a game
const OF_SEEK = ["joinSeek", "cancelSeek"];
// The types that share the gap between new games, and their line of work
const STARTS = ["newGame", "joinSeek"];
const IN_NEW_GAME_LINE = [...STARTS, "cancelSeek"];

// Of a newGame payload, what is passed on to startGame
const GAME_PARAMS = [
  "color",
  "size",
  "komi",
  "opening",
  "tps",
  "caps",
  "flats",
  "caps1",
  "flats1",
  "caps2",
  "flats2",
  "inactiveInterval",
  "flatCounts",
  "stackCounts",
  "showRoads",
  "highlight",
  "scratchboard",
];

const isId = (id) => typeof id === "string" && /^\d+$/.test(id);
const isPlyIndex = ({ plyIndex }) => Number.isInteger(plyIndex);

// A new game against nobody in particular is a seek
const postsSeek = ({ type, payload }) =>
  type === "newGame" && payload.opponentId == null;

// A new game naming a finished one is to follow it where it was played
const followsGame = ({ type, gameId }) => type === "newGame" && gameId != null;

const isGameId = (id) => typeof id === "string" && id !== "";

// Whether the channel's last game was between exactly these two
function playedLast(channelId, ids) {
  const game = util.getGameData({ channelId });
  if (!game) return false;
  const players = [game.player1Id, game.player2Id];
  return players.sort().join() === [...ids].sort().join();
}

const namesSeek = ({ seekId, ...rest }) =>
  typeof seekId === "string" &&
  seekId.length > 0 &&
  seekId.length <= MAX_SEEK_ID_LENGTH &&
  Object.keys(rest).length === 0;

// What each type's payload must hold
const PAYLOADS = {
  move: (payload) =>
    typeof payload.ply === "string" &&
    payload.ply.length <= MAX_PLY_LENGTH &&
    isPlyIndex(payload),
  undo: isPlyIndex,
  draw: isPlyIndex,
  resign: isPlyIndex,
  rematch: () => true,
  chat(payload) {
    if (typeof payload.text !== "string") return false;
    const { length } = payload.text.trim();
    return length > 0 && length <= MAX_TEXT_LENGTH;
  },
  joinSeek: namesSeek,
  cancelSeek: namesSeek,
  newGame: (payload) =>
    (payload.opponentId == null || isId(payload.opponentId)) &&
    GAME_PARAMS.every(
      (key) =>
        payload[key] == null ||
        ["string", "number", "boolean"].includes(typeof payload[key]),
    ),
};

// The options of a newGame payload that were given
function gameParams(payload) {
  const params = {};
  for (const key of GAME_PARAMS) {
    if (payload[key] != null) params[key] = payload[key];
  }
  if (params.color === "random") delete params.color;
  return params;
}

// The types made against a position, which must still be the game's
const AT_PLY = ["move", "undo", "draw", "resign"];

const ACTIONS = {
  move: (msg, { ply }) => util.handleMove(msg, ply),
  undo: (msg) => undo.execute(msg),
  draw: (msg) => draw.execute(msg),
  resign: (msg) => resign.execute(msg),
  rematch: (msg) => rematch.execute(msg),
  newGame: (msg, payload, opponent) =>
    startGame(msg, opponent, gameParams(payload)),
};

function isValid(request) {
  const { type, gameId, payload } = request;
  if (!Object.hasOwn(PAYLOADS, type)) return false;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  if (OF_SEEK.includes(type)) {
    if (gameId != null) return false;
  } else if (type !== "newGame" || followsGame(request)) {
    // A seek follows no game
    if (!isGameId(gameId) || postsSeek(request)) return false;
  }
  return PAYLOADS[type](payload);
}

// Whether the member could post in the channel or thread themselves. A webhook
// isn't held to their permissions, so a chat must be.
function mayPost(channel, member) {
  if (member.isCommunicationDisabled()) return false;
  const send = channel.isThread()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  const permissions = channel.permissionsFor(member);
  return !!permissions?.has([PermissionFlagsBits.ViewChannel, send]);
}

// Whether the member could start a game in the channel by typing /tak there,
// so that a request is no way round a time-out or the channel's permissions
function mayStart(channel, member) {
  if (member.isCommunicationDisabled()) return false;
  return !!channel
    .permissionsFor(member)
    ?.has([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.UseApplicationCommands,
    ]);
}

// A locked thread is closed to all but those who manage threads
function isLockedTo(channel, member) {
  if (!channel.isThread() || !channel.locked) return false;
  const permissions = channel.permissionsFor(member);
  return !permissions?.has(PermissionFlagsBits.ManageThreads);
}

// Whether the member could do in the channel what one of these types asks
function mayAct(type, channel, textChannel, member) {
  if (isLockedTo(channel, member)) return false;
  return AS_MESSAGE.includes(type)
    ? mayPost(channel, member)
    : mayStart(textChannel, member);
}

// Runs the jobs given under one key one at a time, in the order given
function createLines() {
  const lines = new Map();
  return function inTurn(key, job) {
    const turn = (lines.get(key) || Promise.resolve()).then(job);
    const tail = turn
      .catch(() => {})
      .then(() => {
        if (lines.get(key) === tail) lines.delete(key);
      });
    lines.set(key, tail);
    return turn;
  };
}

// A limit on how much is under way at once. Each place is given up by calling
// the function it came with, and passed on in the order asked for.
function createPlaces(count) {
  let free = count;
  let isStopped = false;
  // Claimed requests arrived before those not yet claimed, so they go first
  const claimed = [];
  const unclaimed = [];

  function place() {
    let isGivenUp = false;
    return () => {
      if (isGivenUp) return;
      isGivenUp = true;
      const next = claimed.shift() || unclaimed.shift();
      if (next) next(place());
      else free++;
    };
  }

  function take(queue) {
    if (!free) return new Promise((resolve) => queue.push(resolve));
    free--;
    return Promise.resolve(place());
  }

  return {
    // null once stopped, as nothing more is to be claimed
    toClaim: async () => (isStopped ? null : take(unclaimed)),
    toCarryOut: () => take(claimed),
    stop() {
      isStopped = true;
      unclaimed.splice(0).forEach((resolve) => resolve(null));
    },
  };
}

// What each Discord account has under way, so that none can crowd out the rest.
// The ids must be known to be the caller's.
function createLimits(now) {
  const inFlight = new Map();
  const starting = new Set();
  // When each account's last new game was started
  const started = new Map();
  // When each account's recent chat messages were accepted
  const chatted = new Map();

  return {
    // Whether the account may send another chat message now, counting it if so
    admitChat(discordId) {
      for (const [id, times] of chatted) {
        if (now() - times.at(-1) >= CHAT_WINDOW_MS) chatted.delete(id);
      }
      const recent = (chatted.get(discordId) || []).filter(
        (at) => now() - at < CHAT_WINDOW_MS,
      );
      if (recent.length >= MAX_CHATS) return false;
      chatted.set(discordId, [...recent, now()]);
      return true;
    },
    // Why the request is refused, or else what to call once it's finished
    admit({ type, discordId }) {
      for (const [id, at] of started) {
        if (now() - at >= NEW_GAME_GAP_MS) started.delete(id);
      }
      const isStart = STARTS.includes(type);
      if (isStart && (starting.has(discordId) || started.has(discordId))) {
        return { refusal: TOO_FAST };
      }
      const count = inFlight.get(discordId) || 0;
      if (count >= MAX_IN_FLIGHT) return { refusal: TOO_MANY };

      inFlight.set(discordId, count + 1);
      if (isStart) starting.add(discordId);
      return {
        release(isStarted) {
          const left = inFlight.get(discordId) - 1;
          if (left) inFlight.set(discordId, left);
          else inFlight.delete(discordId);
          if (!isStart) return;
          starting.delete(discordId);
          if (isStarted) started.set(discordId, now());
        },
      };
    },
  };
}

function createHandler({
  store,
  config,
  client,
  chat,
  onError = console.error,
  now = Date.now,
}) {
  const inTurn = createLines();
  const places = createPlaces(MAX_AT_ONCE);
  const limits = createLimits(now);

  function report(err) {
    try {
      onError(err);
    } catch (failure) {
      console.error(failure);
    }
  }

  // null if it can't be had. An error that isn't Discord saying there's no such
  // thing is for the operator to see.
  const fetched = (promise) =>
    promise.catch((err) => {
      if (!NOT_THERE.includes(err?.code)) report(err);
      return null;
    });

  const isExpired = ({ createdAt }) =>
    !(now() - createdAt?.toMillis() <= MAX_AGE_MS);

  // Where the game a new one is to follow was played, or nothing if that's
  // unknown or gone, for the new one to start from the home channel instead.
  // Throws if Discord can't say for now.
  async function findFollowed(gameId) {
    const thread = await store.gameChannel(gameId);
    if (!thread || !Object.hasOwn(config.guilds, thread.guildId)) return;
    const { guildId, channelId } = thread;
    const channel = await client.channels.fetch(channelId).catch((err) => {
      if (!NOT_THERE.includes(err?.code)) throw err;
    });
    if (channel?.guildId !== guildId) return;
    return { guildId, channelId, channel, isFollowing: true };
  }

  // The thread the request's game is in, for a new game the channel of the game
  // it follows or else the home channel, or for a seek's request the channel
  // the seek is in. null if there's none takBot can act in.
  async function findPlace(request) {
    const { type, gameId, payload } = request;
    if (followsGame(request)) {
      const followed = await findFollowed(gameId);
      if (followed) return followed;
    }
    let guildId;
    let channelId;
    if (OF_SEEK.includes(type)) {
      const seek = seeks.get(payload.seekId);
      if (!seek || !Object.hasOwn(config.guilds, seek.guildId)) return null;
      ({ guildId, channelId } = seek);
    } else if (type === "newGame") {
      const home = Object.entries(config.guilds).find(
        ([, guild]) => guild?.homeChannelId,
      );
      if (!home) return null;
      guildId = home[0];
      channelId = home[1].homeChannelId;
    } else {
      const thread = await store.gameChannel(gameId);
      if (!thread || !Object.hasOwn(config.guilds, thread.guildId)) return null;
      ({ guildId, channelId } = thread);
    }
    const channel = await fetched(client.channels.fetch(channelId));
    if (!channel) return null;
    if (type === "newGame") {
      if (channel.guildId !== guildId) return null;
    } else if (!OF_SEEK.includes(type) && !isCurrent(channelId, gameId)) {
      return null;
    }
    return { guildId, channelId, channel };
  }

  // Whether the channel is still on this game, not a rematch of it
  function isCurrent(channelId, gameId) {
    return util.getGameData({ channelId })?.gameId === gameId;
  }

  // Run the action, finishing the request as soon as its change is made:
  // posting, pinning and renaming can take minutes when Discord rate-limits.
  // Resolves only when the action is over, so the channel's next one waits.
  async function act(request, msg, opponent, finish) {
    const { type, payload } = request;
    function onChanged({ channelId, kind, gameId }) {
      if (channelId !== msg.channelId) return;
      gameEvents.off("changed", onChanged);
      // The action may not have recorded its result yet
      const isNewGame = kind === "start" || kind === "rematch";
      finish("done", {
        ...(isNewGame && { result: { gameId, channelId } }),
      });
    }
    gameEvents.on("changed", onChanged);
    try {
      const { ok, error, gameId, channelId } = await runRemote(async (m) => {
        try {
          await ACTIONS[type](m, payload, opponent);
        } catch (err) {
          report(err);
          m.rejection = FAILED;
        }
      }, msg);
      if (!ok) {
        return finish("rejected", { reason: error }, msg.madeThread);
      }
      return finish("done", {
        ...(gameId && { result: { gameId, channelId } }),
      });
    } finally {
      gameEvents.off("changed", onChanged);
    }
  }

  // Post, join or cancel a seek. These say when they're done themselves: the
  // change events are a game's, and a seek has none.
  async function actOnSeek(request, channel, member, finish) {
    const { type, discordId, payload } = request;
    const id = payload.seekId;
    let outcome;
    if (type === "joinSeek") {
      outcome = await seeks.join({ id, member, client });
    } else if (type === "cancelSeek") {
      outcome = await seeks.cancel({ id, memberId: discordId, client });
    } else {
      const params = gameParams(payload);
      // To a seek these are as good as left out, and so aren't kept as given
      for (const key of ["size", "opening"]) {
        if (!params[key]) delete params[key];
      }
      outcome = await seeks.post({ channel, member, params });
    }
    const { error, reason = error, madeThread, seek, gameId } = outcome;
    if (error) return finish("rejected", { reason }, madeThread);
    let result;
    if (seek) {
      const { channelId, messageId, isPublic: listed } = seek;
      // An unlisted seek isn't mirrored, so only this tells PTN Ninja of it
      result = { seekId: seek.id, channelId, messageId, listed };
    } else if (gameId) {
      result = { gameId, channelId: outcome.channelId };
    }
    finish("done", { ...(result && { result }) });
  }

  // Post the message in the thread as its sender, and hand it to the mirror
  async function say(request, channel, member, finish) {
    const { discordId, gameId, payload } = request;
    const reject = (reason) => finish("rejected", { reason });
    if (!chat) return reject(NO_CHAT);
    if (!limits.admitChat(discordId)) return reject(SLOW_DOWN);
    let message;
    try {
      const text = payload.text.trim();
      message = await postAs({ client, channel, member, text });
    } catch (err) {
      // Discord's error names the URL it failed at, and so the webhook's
      // token, which mustn't reach the logs
      const { message, code, status } = err;
      report(Object.assign(new Error(message), { code, status }));
      return reject(NO_CHAT);
    }
    const author = {
      discordId,
      name: member.displayName,
      avatar: member.displayAvatarURL({ size: 128 }),
    };
    chat.record(message, author, gameId);
    finish("done");
  }

  // The checks made as soon as it's claimed, without waiting for its turn:
  // where to carry it out, or null if it has been refused. finish calls
  // whenFinished, which takes it off its account's count.
  async function admit(request, finish, whenFinished) {
    const { uid, discordId, tooLarge } = request;
    const reject = (reason) => {
      finish("rejected", { reason });
      return null;
    };

    if (tooLarge) return reject("Invalid request");
    if (isExpired(request)) return reject("Expired");
    if (!isValid(request)) return reject("Invalid request");
    const isOfSeeks = OF_SEEK.includes(request.type) || postsSeek(request);
    if (isOfSeeks && config.seeks === false) return reject("Invalid request");
    if (
      !isId(discordId) ||
      typeof uid !== "string" ||
      (await store.linkedUid(discordId)) !== uid
    ) {
      return reject("Not your Discord account");
    }
    const { refusal, release } = limits.admit(request);
    if (refusal) return reject(refusal);
    whenFinished(release);
    return (
      (await findPlace(request)) ||
      reject(OF_SEEK.includes(request.type) ? NO_SEEK : "Game unavailable")
    );
  }

  // Run when the channel is free for it
  async function carryOut(request, place, finish) {
    const { type, discordId, gameId, payload } = request;
    const { guildId, channelId, channel, isFollowing } = place;
    const reject = (reason) => finish("rejected", { reason });
    // It may have waited a long while
    if (isExpired(request)) return reject("Expired");

    const guild = await fetched(client.guilds.fetch(guildId));
    const fetchMember = async (id) =>
      guild &&
      // Forced: without the members intent, nothing clears the cache of
      // those who have left
      (await fetched(guild.members.fetch({ user: id, force: true })));
    const member = await fetchMember(discordId);
    if (!member) {
      return reject(type === "joinSeek" ? NO_SEEK : "Not in the server");
    }
    let opponent;
    if (type === "newGame" && !postsSeek(request)) {
      opponent = await fetchMember(payload.opponentId);
      if (!opponent) return reject("Opponent not in the server");
    }
    // A thread's permissions are worked out from its parent's
    let textChannel;
    const isHeld = HELD_IN_CHANNEL.includes(type);
    if (isHeld) {
      textChannel = await fetched(textChannelOf(client, channel));
      if (!textChannel) {
        return reject(type === "chat" ? NO_CHAT : "Game unavailable");
      }
    }

    // Nothing may be awaited from here until the action has begun, so that
    // no command in the channel can come between these checks and it
    if (OF_SEEK.includes(type) || postsSeek(request)) {
      // Nothing about a channel is for someone who can't view it
      const canView = () =>
        channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel);
      if (type === "joinSeek") {
        if (!canView()) return reject(NO_SEEK);
        if (member.isCommunicationDisabled()) return reject(NOT_ALLOWED);
      }
      if (postsSeek(request) && !mayStart(textChannel, member)) {
        return reject(NOT_ALLOWED);
      }
      // Someone else's seek is answered as one that isn't there
      const isOthers = seeks.get(payload.seekId)?.posterId !== discordId;
      if (type === "cancelSeek" && isOthers) return reject(NO_SEEK);
      return actOnSeek(request, channel, member, finish);
    }
    if (type !== "newGame" && !isCurrent(channelId, gameId)) {
      return reject("Game unavailable");
    }
    // Nothing is to be done in a thread for someone who isn't a player in it
    if (
      isFollowing &&
      !playedLast(channelId, [discordId, payload.opponentId])
    ) {
      return reject("Game unavailable");
    }
    if (isHeld && !mayAct(type, channel, textChannel, member)) {
      return reject(NOT_ALLOWED);
    }
    if (type === "chat") return say(request, channel, member, finish);
    if (AT_PLY.includes(type)) {
      const ptn = fs.readFileSync(paths.ptnFile(gameId), "utf8");
      if (parsePtn(ptn).plies.length !== payload.plyIndex) {
        return reject("Out of sync");
      }
    }
    const msg = createRemoteMessage({ channel, member });
    return act(request, msg, opponent, finish);
  }

  // Resolves once the request is finished, found to be another's to carry out,
  // or left pending because the handler has stopped. Never rejects.
  async function handle(request) {
    const giveUp = await places.toClaim();
    if (!giveUp) return;
    try {
      if (!(await store.claimRequest(request.id))) return giveUp();
    } catch (err) {
      giveUp();
      return report(err);
    }

    let isFinished = false;
    let release;
    let settle;
    const finished = new Promise((resolve) => {
      settle = resolve;
    });
    // A new game counts as started once it has a thread, however it then ends
    function finish(status, outcome, madeThread) {
      if (isFinished) return;
      isFinished = true;
      release?.(status === "done" || madeThread);
      settle(
        store.finishRequest(request.id, { status, ...outcome }).catch(report),
      );
    }
    function fail(err) {
      report(err);
      finish("rejected", { reason: FAILED });
    }

    const admission = admit(request, finish, (done) => {
      release = done;
    }).catch((err) => {
      fail(err);
      return null;
    });
    // A refused request keeps its place until the refusal is written
    admission.then((place) => (place ? giveUp() : finished.then(giveUp)));

    // Taken up here, in the order claimed, as the channel isn't known yet and
    // the checks that find it may not end in that order
    const line = IN_NEW_GAME_LINE.includes(request.type)
      ? "newGame"
      : `game ${request.gameId}`;
    inTurn(line, async () => {
      const place = await admission;
      if (!place) return;
      const turn = inTurn(`channel ${place.channelId}`, async () => {
        // Asked for only now, so that no place is held while waiting for a
        // channel. It's given up once the answer is written, however long the
        // action takes; every way out of carrying it out answers it.
        finished.then(await places.toCarryOut());
        await carryOut(request, place, finish);
      });
      // A wait for some game's thread mustn't hold up the other new games
      if (!place.isFollowing) return turn;
      turn.catch(fail);
    }).catch(fail);
    return finished;
  }

  // Those claimed are still carried out
  handle.stop = places.stop;
  return handle;
}

module.exports = { createHandler, GAME_PARAMS, MAX_AGE_MS };
