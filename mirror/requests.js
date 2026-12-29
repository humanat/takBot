// Carries out the requests PTN Ninja writes for a Discord-connected player,
// each as that player would in the game's thread. A request is written by the
// player's own browser, so nothing in it is trusted until checked here; who is
// a player, whose turn it is and what is legal are the commands' to decide.
const fs = require("fs");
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

const MAX_AGE_MS = 5 * 60e3;
const FAILED = "Something went wrong.";
// Its comments go into the PTN and the mirrored game, which a browser could
// otherwise grow without bound
const MAX_PLY_LENGTH = 500;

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

const fetched = (promise) => promise.catch(() => null);

function createHandler({
  store,
  config,
  client,
  onError = console.error,
  now = Date.now,
}) {
  const inTurn = createLines();

  function report(err) {
    try {
      onError(err);
    } catch (failure) {
      console.error(failure);
    }
  }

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
      if (!ok) return finish("rejected", { reason: error });
      return finish("done", {
        ...(gameId && { result: { gameId, channelId } }),
      });
    } finally {
      gameEvents.off("changed", onChanged);
    }
  }

  // Everything after the claim. finish only takes effect the first time.
  async function carryOut(request, finish) {
    const { type, uid, discordId, gameId, payload, createdAt } = request;
    const reject = (reason) => finish("rejected", { reason });

    if (!(now() - createdAt?.toMillis() <= MAX_AGE_MS)) {
      return reject("Expired");
    }
    if (!isValid(request)) return reject("Invalid request");
    if (
      !isId(discordId) ||
      typeof uid !== "string" ||
      (await store.linkedUid(discordId)) !== uid
    ) {
      return reject("Not your Discord account");
    }
    const place = await findPlace(request);
    if (!place) return reject("Game unavailable");
    const { guildId, channelId, channel } = place;

    return inTurn(`channel ${channelId}`, async () => {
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

      // Nothing may be awaited from here until the action has begun, so that
      // no command in the channel can come between these checks and it
      if (type !== "newGame" && !isCurrent(channelId, gameId)) {
        return reject("Game unavailable");
      }
      if (AT_PLY.includes(type)) {
        const ptn = fs.readFileSync(paths.ptnFile(gameId), "utf8");
        if (parsePtn(ptn).plies.length !== payload.plyIndex) {
          return reject("Out of sync");
        }
      }
      const msg = createRemoteMessage({ channel, member });
      return act(request, msg, opponent, finish);
    });
  }

  // Resolves once the request is finished, or found to be another's to carry
  // out. Never rejects.
  return async function handle(request) {
    try {
      if (!(await store.claimRequest(request.id))) return;
    } catch (err) {
      return report(err);
    }

    let isFinished = false;
    let settle;
    const finished = new Promise((resolve) => {
      settle = resolve;
    });
    function finish(status, outcome) {
      if (isFinished) return;
      isFinished = true;
      settle(
        store.finishRequest(request.id, { status, ...outcome }).catch(report),
      );
    }

    // Taken up here, in the order claimed, as the channel isn't known yet and
    // the checks that find it may not end in that order
    const line =
      request.type === "newGame" ? "newGame" : `game ${request.gameId}`;
    inTurn(line, () => carryOut(request, finish)).catch((err) => {
      report(err);
      finish("rejected", { reason: FAILED });
    });
    return finished;
  };
}

module.exports = { createHandler, MAX_AGE_MS };
