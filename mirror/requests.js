// Carries out the requests PTN Ninja writes for a Discord-connected player,
// each as that player would in the game's thread. A request is written by the
// player's own browser, so nothing in it is trusted until checked here; who is
// a player, whose turn it is and what is legal are the commands' to decide.
const fs = require("fs");
const { PermissionFlagsBits } = require("discord.js");
const util = require("../util");
const paths = require("../paths");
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
  newGame: (payload) =>
    isId(payload.opponentId) &&
    GAME_PARAMS.every(
      (key) =>
        payload[key] == null ||
        ["string", "number", "boolean"].includes(typeof payload[key]),
    ),
};

// The types made against a position, which must still be the game's
const AT_PLY = ["move", "undo", "draw", "resign"];

const ACTIONS = {
  move: (msg, { ply }) => util.handleMove(msg, ply),
  undo: (msg) => undo.execute(msg),
  draw: (msg) => draw.execute(msg),
  resign: (msg) => resign.execute(msg),
  rematch: (msg) => rematch.execute(msg),
  newGame(msg, payload, opponent) {
    const params = {};
    for (const key of GAME_PARAMS) {
      if (payload[key] != null) params[key] = payload[key];
    }
    if (params.color === "random") delete params.color;
    return startGame(msg, opponent, params);
  },
};

function isValid({ type, gameId, payload }) {
  if (!Object.hasOwn(PAYLOADS, type)) return false;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  if (type !== "newGame" && !(typeof gameId === "string" && gameId)) {
    return false;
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
      const isNewGame = type === "newGame";
      if (isNewGame && (starting.has(discordId) || started.has(discordId))) {
        return { refusal: TOO_FAST };
      }
      const count = inFlight.get(discordId) || 0;
      if (count >= MAX_IN_FLIGHT) return { refusal: TOO_MANY };

      inFlight.set(discordId, count + 1);
      if (isNewGame) starting.add(discordId);
      return {
        release(isStarted) {
          const left = inFlight.get(discordId) - 1;
          if (left) inFlight.set(discordId, left);
          else inFlight.delete(discordId);
          if (!isNewGame) return;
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

  // The thread the request's game is in, or for a new game the home channel
  // it is started from. null if there's none takBot can act in.
  async function findPlace({ type, gameId }) {
    let guildId;
    let channelId;
    if (type === "newGame") {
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
    } else if (!isCurrent(channelId, gameId)) {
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
    return (await findPlace(request)) || reject("Game unavailable");
  }

  // Run when the channel is free for it
  async function carryOut(request, { guildId, channelId, channel }, finish) {
    const { type, discordId, gameId, payload } = request;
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
    if (!member) return reject("Not in the server");
    let opponent;
    if (type === "newGame") {
      opponent = await fetchMember(payload.opponentId);
      if (!opponent) return reject("Opponent not in the server");
    }
    // A thread's permissions are worked out from its parent's
    if (type === "chat" && !(await fetched(textChannelOf(client, channel)))) {
      return reject(NO_CHAT);
    }

    // Nothing may be awaited from here until the action has begun, so that
    // no command in the channel can come between these checks and it
    if (type !== "newGame" && !isCurrent(channelId, gameId)) {
      return reject("Game unavailable");
    }
    if (type === "chat") {
      if (!mayPost(channel, member)) return reject(NOT_ALLOWED);
      return say(request, channel, member, finish);
    }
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
    const line =
      request.type === "newGame" ? "newGame" : `game ${request.gameId}`;
    inTurn(line, async () => {
      const place = await admission;
      if (!place) return;
      return inTurn(`channel ${place.channelId}`, async () => {
        // Asked for only now, so that no place is held while waiting for a
        // channel. It's given up once the answer is written, however long the
        // action takes; every way out of carrying it out answers it.
        finished.then(await places.toCarryOut());
        await carryOut(request, place, finish);
      });
    }).catch(fail);
    return finished;
  }

  // Those claimed are still carried out
  handle.stop = places.stop;
  return handle;
}

module.exports = { createHandler, GAME_PARAMS, MAX_AGE_MS };
