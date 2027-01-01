const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");
const fs = require("fs");
const path = require("path");
const { PermissionsBitField } = require("discord.js");
const { gameEvents, emitGameChanged, emitSeekChanged } = require("../events");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");
const { createRemoteMessage, runRemote } = require("../remote");
const { startGame } = require("../commands/tak");
const undo = require("../commands/undo");
const draw = require("../commands/draw");
const resign = require("../commands/resign");
const rematch = require("../commands/rematch");
const end = require("../commands/end");
const { buildGame } = require("../mirror/build");
const mirrorModule = require("../mirror/index");
const seeks = require("../seeks");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
// Requests and seeks are off, but for the tests of them at the end
const config = {
  guilds: { g1: {} },
  requests: false,
  chat: false,
  seeks: false,
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// Records its calls as [method, gameId, documents]
function fakeStore(overrides = {}) {
  const calls = [];
  // Which game each channel was said to have moved on to
  const marks = [];
  const store = {
    calls,
    marks,
    setNextGame:
      overrides.setNextGame ||
      (async (...args) => void marks.push(args.join(" "))),
    collection: "t_gamesPublic",
    // Not a call: it's made once, at every start
    ongoingGames: overrides.ongoingGames || (async () => []),
    // Nor these, which mirror-profiles.test.js covers
    writeProfile: async () => {},
  };
  for (const method of [
    "writeGame",
    "writeGameKeepingPlayers",
    "markChannelGone",
    "deleteGame",
  ]) {
    store[method] = async (...args) => {
      calls.push([method, ...args]);
      return overrides[method]?.(...args);
    };
  }
  return store;
}

function fakeClient(fetch = async () => ({ guildId: "g1", parentId: "p1" })) {
  const fetched = [];
  return {
    fetched,
    users: h.fakeUsers(),
    channels: {
      fetch(id) {
        fetched.push(id);
        return fetch(id);
      },
    },
  };
}

// Start the mirror for one test, failing it on an unhandled rejection. Retry
// timers are recorded in `timers`, and only fired by the test.
function startMirror(t, options = {}) {
  const store = options.store || fakeStore();
  const client = options.client || fakeClient();
  const errors = [];
  const timers = [];
  const logged = [];
  const mirror = mirrorModule.start(client, {
    config,
    store,
    log: (line) => logged.push(line),
    onError: (err) => errors.push(err),
    setTimeout: (callback) => void timers.push(callback),
  });
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(async () => {
    mirror.stop();
    await settle();
    process.off("unhandledRejection", onUnhandled);
    assert.deepStrictEqual(unhandled, []);
  });
  return { mirror, store, client, errors, timers, logged };
}

function seed(channelId = "900", overrides = {}) {
  const channel = h.fakeChannel(channelId, "Ann-🆚-Bob");
  const { gameId } = h.seedGame(channel, overrides);
  return { channel, gameId };
}

const expected = (gameId, channelId) =>
  buildGame({
    gameId,
    channelId,
    discord: { guildId: "g1", channelId, parentId: "p1", exists: true },
  });

const moveRemotely = (channel, member, ply) =>
  runRemote(
    (msg) => util.handleMove(msg, ply),
    createRemoteMessage({ channel, member }),
  );

test("each change writes the game as it then is", async (t) => {
  h.useTempRoot(t);
  const { mirror, store, errors } = startMirror(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const { gameId } = await runRemote(
    (msg) => startGame(msg, bob(), { color: "white", size: 5 }),
    createRemoteMessage({ channel: home, member: ann() }),
  );
  const channel = home.createdThreads[0];

  const actions = [
    async () => {},
    () => h.play(channel, ["a1"]),
    () => undo.execute(h.interaction(channel, ann())),
    () => draw.execute(h.interaction(channel, ann())),
    () => resign.execute(h.interaction(channel, bob())),
  ];
  const states = [];
  for (const [index, action] of actions.entries()) {
    await action();
    await mirror.idle();
    assert.strictEqual(store.calls.length, index + 1);
    const documents = expected(gameId, channel.id);
    assert.ok(documents);
    assert.deepStrictEqual(store.calls.at(-1), [
      "writeGame",
      gameId,
      documents,
    ]);
    const { plyIndex, drawOffer, result } = documents.game.state;
    states.push([plyIndex, drawOffer, result]);
  }
  assert.deepStrictEqual(states, [
    [0, null, ""],
    [1, null, ""],
    [0, null, ""],
    [0, 1, ""],
    [0, null, "1-0"],
  ]);
  assert.deepStrictEqual(errors, []);
});

test("a channel's guild is fetched once and kept", async (t) => {
  h.useTempRoot(t);
  const { channel } = seed();
  const { mirror, client } = startMirror(t);
  await mirror.idle();
  await h.play(channel, ["a1"]);
  await mirror.idle();
  assert.deepStrictEqual(client.fetched, ["900"]);
  const file = path.join(paths.channelDir("900"), "meta", "discord.json");
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    guildId: "g1",
    parentId: "p1",
  });

  const other = fakeClient();
  assert.deepStrictEqual(await mirrorModule.resolveDiscord(other, "900"), {
    guildId: "g1",
    parentId: "p1",
  });
  assert.deepStrictEqual(other.fetched, []);
});

test("an unreadable discord.json is fetched again", async (t) => {
  h.useTempRoot(t);
  seed();
  const file = path.join(paths.channelDir("900"), "meta", "discord.json");
  fs.writeFileSync(file, "{");
  const discord = { guildId: "g1", parentId: "p1" };
  assert.deepStrictEqual(
    await mirrorModule.resolveDiscord(fakeClient(), "900"),
    discord,
  );
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), discord);
});

test("a channel deleted while it's fetched isn't brought back", async (t) => {
  h.useTempRoot(t);
  const { channel } = seed();
  const client = fakeClient(async () => {
    util.removeChannelFolder(channel);
    return { guildId: "g1", parentId: "p1" };
  });
  assert.strictEqual(await mirrorModule.resolveDiscord(client, "900"), null);
  assert.strictEqual(fs.existsSync(paths.channelDir("900")), false);
});

test("a game in another guild isn't mirrored", async (t) => {
  h.useTempRoot(t);
  const { channel } = seed();
  // "constructor" is in every object, but isn't a listed guild
  for (const guildId of ["g2", "constructor"]) {
    fs.rmSync(path.join(paths.channelDir("900"), "meta", "discord.json"), {
      force: true,
    });
    const client = fakeClient(async () => ({ guildId, parentId: "p1" }));
    const { mirror, store, errors } = startMirror(t, { client });
    await h.play(channel, [guildId === "g2" ? "a1" : "b1"]);
    await mirror.idle();
    mirror.stop();
    assert.deepStrictEqual(store.calls, []);
    assert.deepStrictEqual(errors, []);
  }
});

test("a game whose guild can't be established isn't mirrored", async (t) => {
  h.useTempRoot(t);
  seed();
  const fetches = [
    [
      async () => {
        throw new Error("Unknown Channel");
      },
      "Unknown Channel",
    ],
    [
      () => {
        throw new Error("not ready");
      },
      "not ready",
    ],
    [async () => null],
    [async () => ({ parentId: null })],
  ];
  for (const [fetch, message] of fetches) {
    const { mirror, store, errors, timers } = startMirror(t, {
      client: fakeClient(fetch),
    });
    await mirror.idle();
    mirror.stop();
    assert.deepStrictEqual(store.calls, []);
    // A failed fetch is reported, and not retried
    assert.deepStrictEqual(
      errors.map((err) => err.message),
      message ? [message] : [],
    );
    assert.strictEqual(timers.length, 0);
  }
});

test("an ongoing blind game is written only once it ends", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed("900", { blind: true });
  const { mirror, store } = startMirror(t);
  await h.play(channel, ["a1"]);
  await mirror.idle();
  assert.deepStrictEqual(store.calls, []);
  await resign.execute(h.interaction(channel, ann()));
  await mirror.idle();
  assert.deepStrictEqual(store.calls, [
    ["writeGame", gameId, expected(gameId, "900")],
  ]);
});

test("a cancelled game is deleted", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  const { mirror, store } = startMirror(t);
  await mirror.idle();
  await end.execute(h.interaction(channel, ann()));
  await mirror.idle();
  assert.deepStrictEqual(store.calls.slice(1), [["deleteGame", gameId]]);
});

test("a cancelled game's images go with its chat", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  const order = [];
  const store = fakeStore({ deleteGame: () => void order.push("chat") });
  const images = { removeGame: (id) => void order.push(id) };
  await end.execute(h.interaction(channel, ann()));
  const context = { store, config, client: fakeClient(), images };
  await mirrorModule.syncGame(context, { channelId: "900", gameId });
  assert.deepStrictEqual(order, ["chat", gameId]);
});

test("images are kept only with a bucket, and with chat on", async (t) => {
  h.useTempRoot(t);
  for (const [chat, storageBucket] of [
    [true, "b"],
    [true, null],
    [false, "b"],
  ]) {
    const { channel, gameId } = seed();
    const removed = [];
    const bucket = { removeAll: async (folder) => void removed.push(folder) };
    const asked = [];
    const logged = [];
    const store = fakeStore();
    store.channelGames = async () => [];
    const mirror = mirrorModule.start(
      Object.assign(new EventEmitter(), fakeClient()),
      {
        config: { ...config, chat, storageBucket, collectionPrefix: "t_" },
        store,
        openBucket(given) {
          asked.push(given.storageBucket);
          return given.storageBucket && bucket;
        },
        log: (line) => void logged.push(line),
        onError: () => {},
        setTimeout: () => {},
      },
    );
    await mirror.idle();
    await end.execute(h.interaction(channel, ann()));
    await mirror.idle();
    await settle();
    mirror.stop();
    const isOn = chat && !!storageBucket;
    assert.deepStrictEqual(removed, isOn ? [`t_chat/${gameId}/`] : []);
    assert.deepStrictEqual(asked, chat ? [storageBucket] : []);
    assert.deepStrictEqual(
      logged,
      isOn
        ? ["Mirroring to t_gamesPublic", "Copying chat images to b"]
        : ["Mirroring to t_gamesPublic"],
    );
  }
});

test("a deleted channel leaves an ended game, marked", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  await resign.execute(h.interaction(channel, ann()));
  const { mirror, store } = startMirror(t);
  await mirror.idle();
  util.removeChannelFolder(channel);
  await mirror.idle();
  // Its ending goes too, in case it was never written
  const documents = buildGame({ gameId, channelId: null, discord: null });
  assert.strictEqual(documents.game.state.result, "0-1");
  assert.deepStrictEqual(store.calls.slice(1), [
    ["writeGameKeepingPlayers", gameId, documents],
    ["markChannelGone", "900"],
  ]);
});

test("a deleted channel is marked though its game can't be built", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  fs.rmSync(paths.channelDir(channel.id), { recursive: true });
  const file = paths.ptnFile(gameId);
  const store = fakeStore();
  const errors = [];
  const sync = () =>
    mirrorModule.syncGame(
      {
        store,
        config,
        client: fakeClient(),
        onError: (err) => errors.push(err.message),
      },
      { channelId: "900", gameId },
    );

  // Never finished
  await sync();
  assert.deepStrictEqual(store.calls, [["markChannelGone", "900"]]);
  assert.deepStrictEqual(errors, []);

  fs.appendFileSync(file, " nonsense");
  await sync();
  assert.deepStrictEqual(store.calls.slice(1), [["markChannelGone", "900"]]);
  assert.deepStrictEqual(errors, ["Unreadable PTN: nonsense"]);
});

test("a write that lands after its channel was deleted is marked", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  await resign.execute(h.interaction(channel, ann()));
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const store = fakeStore({
    writeGame: (id) => (id === gameId ? held : undefined),
  });
  const { mirror } = startMirror(t, { store });
  await settle();
  await rematch.execute(h.interaction(channel, ann()));
  const second = util.getGameData({ channel }).gameId;
  await settle();
  util.removeChannelFolder(channel);
  await settle();
  assert.deepStrictEqual(store.calls.slice(-2), [
    ["deleteGame", second],
    ["markChannelGone", "900"],
  ]);

  const count = store.calls.length;
  release();
  await mirror.idle();
  assert.deepStrictEqual(store.calls.slice(count), [
    ["markChannelGone", "900"],
  ]);
});

test("so is a late write of a game before a rematch", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  await resign.execute(h.interaction(channel, ann()));
  await rematch.execute(h.interaction(channel, ann()));
  const store = fakeStore({
    writeGameKeepingPlayers: () => util.removeChannelFolder(channel),
  });
  await mirrorModule.syncGame(
    { store, config, client: fakeClient() },
    { channelId: "900", gameId },
  );
  assert.deepStrictEqual(
    store.calls.map(([method, id]) => [method, id]),
    [
      ["writeGameKeepingPlayers", gameId],
      ["markChannelGone", "900"],
    ],
  );
});

test("a deleted channel takes its ongoing game with it, and marks the rest", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  const { mirror, store } = startMirror(t);
  await mirror.idle();
  util.removeChannelFolder(channel);
  await mirror.idle();
  assert.deepStrictEqual(store.calls.slice(1), [
    ["deleteGame", gameId],
    ["markChannelGone", "900"],
  ]);
});

test("a late job for a game before a rematch still writes its end", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  const { mirror, store } = startMirror(t);
  await resign.execute(h.interaction(channel, ann()));
  await mirror.idle();
  await rematch.execute(h.interaction(channel, ann()));
  await mirror.idle();
  const second = util.getGameData({ channel }).gameId;
  assert.notStrictEqual(second, gameId);
  assert.deepStrictEqual(store.calls.at(-1), [
    "writeGame",
    second,
    expected(second, "900"),
  ]);

  const count = store.calls.length;
  emitGameChanged("900", "end", gameId);
  await mirror.idle();
  assert.deepStrictEqual(store.calls.slice(count), [
    ["writeGameKeepingPlayers", gameId, expected(gameId, "900")],
  ]);
  const { state } = store.calls.at(-1)[2].game;
  assert.strictEqual(state.hasEnded, true);
  assert.strictEqual(state.result, "0-1");
});

test("a final write that fails is retried after a rematch", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  let isOffline = false;
  const store = fakeStore({
    writeGame() {
      if (isOffline) throw new Error("offline");
    },
  });
  const { mirror, timers } = startMirror(t, { store });
  await mirror.idle();
  isOffline = true;
  await resign.execute(h.interaction(channel, ann()));
  await settle();
  isOffline = false;
  await rematch.execute(h.interaction(channel, ann()));
  await settle();
  assert.strictEqual(timers.length, 1);
  timers[0]();
  await mirror.idle();
  assert.deepStrictEqual(store.calls.at(-1), [
    "writeGameKeepingPlayers",
    gameId,
    expected(gameId, "900"),
  ]);
});

test("a rematch that starts while the guild is fetched is noticed", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  await resign.execute(h.interaction(channel, ann()));
  const store = fakeStore();
  const client = fakeClient(async () => {
    await rematch.execute(h.interaction(channel, ann()));
    return { guildId: "g1", parentId: "p1" };
  });
  await mirrorModule.syncGame(
    { store, config, client },
    { channelId: "900", gameId },
  );
  assert.deepStrictEqual(store.calls, [
    ["writeGameKeepingPlayers", gameId, expected(gameId, "900")],
  ]);
});

test("a game before a rematch in another guild isn't mirrored", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  await resign.execute(h.interaction(channel, ann()));
  await rematch.execute(h.interaction(channel, ann()));
  const store = fakeStore();
  const client = fakeClient(async () => ({ guildId: "g2", parentId: "p1" }));
  await mirrorModule.syncGame(
    { store, config, client },
    { channelId: "900", gameId },
  );
  assert.deepStrictEqual(store.calls, []);
});

test("a move doesn't wait for a write that never finishes", async (t) => {
  h.useTempRoot(t);
  const { channel } = seed();
  const store = fakeStore({ writeGame: () => new Promise(() => {}) });
  startMirror(t, { store });
  assert.deepStrictEqual(await moveRemotely(channel, ann(), "a1"), {
    ok: true,
  });
  assert.strictEqual(channel.sent.length, 1);
  assert.strictEqual(channel.sent[0].files.length, 1);
  await settle();
  assert.strictEqual(store.calls.length, 1);
});

test("a failed write leaves the move alone and is retried", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  let isOffline = true;
  const store = fakeStore({
    writeGame() {
      if (isOffline) throw new Error("offline");
    },
  });
  const { mirror, errors, timers } = startMirror(t, { store });
  assert.deepStrictEqual(await moveRemotely(channel, ann(), "a1"), {
    ok: true,
  });
  assert.strictEqual(channel.sent.length, 1);
  assert.strictEqual(channel.sent[0].files.length, 1);
  await settle();
  assert.deepStrictEqual(
    errors.map((err) => err.message),
    ["offline"],
  );
  assert.strictEqual(timers.length, 1);

  // A move made meanwhile is what the retry writes
  await moveRemotely(channel, bob(), "e5");
  await settle();
  assert.strictEqual(timers.length, 1);
  isOffline = false;
  timers[0]();
  await mirror.idle();
  assert.deepStrictEqual(store.calls.at(-1), [
    "writeGame",
    gameId,
    expected(gameId, "900"),
  ]);
  assert.strictEqual(store.calls.at(-1)[2].root.plies.length, 2);
});

test("an unreadable game is logged, not retried", async (t) => {
  h.useTempRoot(t);
  const { gameId } = seed();
  const file = paths.ptnFile(gameId);
  const valid = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, `${valid} nonsense`);
  const { mirror, store, errors, timers } = startMirror(t);
  await mirror.idle();
  assert.deepStrictEqual(store.calls, []);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0].message, /Unreadable PTN: nonsense/);
  assert.strictEqual(timers.length, 0);

  fs.writeFileSync(file, valid);
  emitGameChanged("900", "move", gameId);
  await mirror.idle();
  assert.deepStrictEqual(store.calls, [
    ["writeGame", gameId, expected(gameId, "900")],
  ]);
  assert.strictEqual(errors.length, 1);
});

test("starting writes every game there is", async (t) => {
  const root = h.useTempRoot(t);
  const ongoing = seed("900");
  const ended = seed("901");
  await resign.execute(h.interaction(ended.channel, ann()));
  // None of these is a game to mirror
  fs.mkdirSync(path.join(root, "data", "902", "timers"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "stray"), "");
  for (const [id, contents] of [
    ["903", "{}"],
    ["904", "null"],
    ["905", "{"],
  ]) {
    fs.mkdirSync(path.join(root, "data", id, "meta"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "data", id, "meta", "game.json"),
      contents,
    );
  }

  const { mirror, store, errors } = startMirror(t);
  await mirror.idle();
  const byId = (a, b) => (a[1] < b[1] ? -1 : 1);
  assert.deepStrictEqual(
    [...store.calls].sort(byId),
    [
      ["writeGame", ongoing.gameId, expected(ongoing.gameId, "900")],
      ["writeGame", ended.gameId, expected(ended.gameId, "901")],
    ].sort(byId),
  );
  // Only the damaged file is worth a mention
  assert.strictEqual(errors.length, 1);
});

test("starting says once where the games go", async (t) => {
  h.useTempRoot(t);
  const { channel } = seed();
  const { mirror, logged } = startMirror(t);
  await h.play(channel, ["a1"]);
  await mirror.idle();
  assert.deepStrictEqual(logged, ["Mirroring to t_gamesPublic"]);
});

test("starting catches up the stored ongoing games that no channel names", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId: ended } = seed("900");
  await resign.execute(h.interaction(channel, ann()));
  await rematch.execute(h.interaction(channel, ann()));
  const current = util.getGameData({ channel }).gameId;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const store = fakeStore({ ongoingGames: () => held });
  const { mirror, errors } = startMirror(t, { store });

  // Started during the query, which finds it too
  const { gameId: started } = seed("901");
  emitGameChanged("901", "start", started);
  await settle();
  const names = () => store.calls.map(([method, id]) => [method, id]).sort();
  const before = [
    ["writeGame", current],
    ["writeGame", started],
  ].sort();
  assert.deepStrictEqual(names(), before);
  let isIdle = false;
  const idle = mirror.idle().then(() => (isIdle = true));
  await settle();
  assert.strictEqual(isIdle, false);

  release([
    { gameId: ended, channelId: "900", guildId: "g1" },
    { gameId: current, channelId: "900", guildId: "g1" },
    { gameId: started, channelId: "901", guildId: "g1" },
    { gameId: "1643099406110lost", channelId: "902", guildId: "g1" },
  ]);
  await idle;
  assert.deepStrictEqual(
    names(),
    [
      ...before,
      ["writeGameKeepingPlayers", ended],
      ["deleteGame", "1643099406110lost"],
      ["markChannelGone", "902"],
    ].sort(),
  );
  assert.deepStrictEqual(errors, []);
});

test("starting leaves alone the stored games of servers it doesn't mirror", async (t) => {
  h.useTempRoot(t);
  const store = fakeStore({
    ongoingGames: async () => [
      { gameId: "1643099406110aaaa", channelId: "902", guildId: "g1" },
      { gameId: "1643099406120bbbb", channelId: "903", guildId: "g2" },
      { gameId: "1643099406130cccc", channelId: "904", guildId: undefined },
      // In every object, but not a listed guild
      { gameId: "1643099406140dddd", channelId: "905", guildId: "constructor" },
    ],
  });
  const { mirror, errors, logged } = startMirror(t, { store });
  await mirror.idle();
  assert.deepStrictEqual(store.calls, [
    ["deleteGame", "1643099406110aaaa"],
    ["markChannelGone", "902"],
  ]);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(logged.length, 1);
});

test("a failed query for the stored games is reported, and no more", async (t) => {
  h.useTempRoot(t);
  const { channel } = seed();
  for (const ongoingGames of [
    async () => {
      throw new Error("offline");
    },
    () => {
      throw new Error("offline");
    },
  ]) {
    const store = fakeStore({ ongoingGames });
    const { mirror, errors, timers } = startMirror(t, { store });
    await mirror.idle();
    assert.strictEqual(store.calls.length, 1);
    emitGameChanged("900", "move", util.getGameData({ channel }).gameId);
    await mirror.idle();
    assert.strictEqual(store.calls.length, 2);
    assert.deepStrictEqual(
      errors.map((err) => err.message),
      ["offline"],
    );
    assert.strictEqual(timers.length, 0);
    mirror.stop();
  }
});

test("a mirror stopped during the query does nothing with it", async (t) => {
  h.useTempRoot(t);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const store = fakeStore({ ongoingGames: () => held });
  const { mirror } = startMirror(t, { store });
  mirror.stop();
  release([{ gameId: "1643099406110lost", channelId: "902", guildId: "g1" }]);
  await mirror.idle();
  assert.deepStrictEqual(store.calls, []);
});

test("starting without a data folder is fine", async (t) => {
  const root = h.useTempRoot(t);
  fs.rmdirSync(path.join(root, "data"));
  const { mirror, errors } = startMirror(t);
  await mirror.idle();
  assert.deepStrictEqual(errors, []);
});

test("a change to a game without an ID is ignored", async (t) => {
  h.useTempRoot(t);
  const { mirror, store, errors } = startMirror(t);
  emitGameChanged("900", "move", undefined);
  await mirror.idle();
  assert.deepStrictEqual(store.calls, []);
  assert.deepStrictEqual(errors, []);
});

test("stopping ends the listening and the retries", async (t) => {
  h.useTempRoot(t);
  const { gameId } = seed();
  const before = gameEvents.listenerCount("changed");
  const store = fakeStore({
    writeGame() {
      throw new Error("offline");
    },
  });
  const { mirror, timers } = startMirror(t, { store });
  assert.strictEqual(gameEvents.listenerCount("changed"), before + 1);
  await settle();
  assert.strictEqual(timers.length, 1);

  mirror.stop();
  assert.strictEqual(gameEvents.listenerCount("changed"), before);
  emitGameChanged("900", "move", gameId);
  timers[0]();
  await mirror.idle();
  assert.strictEqual(store.calls.length, 1);
  assert.strictEqual(timers.length, 1);
});

test("without a config nothing is started", () => {
  const before = gameEvents.listenerCount("changed");
  assert.strictEqual(mirrorModule.start(fakeClient(), { config: null }), null);
  assert.strictEqual(gameEvents.listenerCount("changed"), before);
});

test("a config or store that can't be opened is logged", (t) => {
  const { FIRESTORE_EMULATOR_HOST } = process.env;
  delete process.env.FIRESTORE_EMULATOR_HOST;
  t.after(() => {
    if (FIRESTORE_EMULATOR_HOST) {
      process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_EMULATOR_HOST;
    }
  });
  const before = gameEvents.listenerCount("changed");
  const errors = [];
  const onError = (err) => errors.push(err.message);

  const readFileSync = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (file, ...args) =>
    path.basename(String(file)) === "mirror.json"
      ? "{"
      : readFileSync(file, ...args),
  );
  assert.strictEqual(mirrorModule.start(fakeClient(), { onError }), null);
  mock.mock.restore();
  assert.match(errors[0], /^mirror\.json: invalid JSON/);

  assert.strictEqual(
    mirrorModule.start(fakeClient(), {
      config: { projectId: "demo-takbot", guilds: {} },
      onError,
    }),
    null,
  );
  assert.strictEqual(errors[1], "mirror.json: credentials is required");
  assert.strictEqual(gameEvents.listenerCount("changed"), before);
});

// A store that keeps what's asked of it about requests, and a mirror listening
// to it. Its timers are recorded, and only fired by the test.
function startListening(t, overrides = {}) {
  const watches = [];
  const finished = [];
  const deletedBefore = [];
  const timers = [];
  const errors = [];
  const store = Object.assign(fakeStore(), {
    interruptedRequests: async () => [],
    watchRequests(onRequest, onError) {
      const watch = { onRequest, onError, isStopped: false };
      watches.push(watch);
      return () => (watch.isStopped = true);
    },
    async deleteRequestsBefore(date) {
      deletedBefore.push(date);
      return 0;
    },
    claimRequest: async () => true,
    async finishRequest(id, outcome) {
      finished.push({ id, ...outcome });
    },
    ...overrides,
  });
  const mirror = mirrorModule.start(fakeClient(), {
    config: { ...config, requests: true },
    store,
    log: () => {},
    onError: (err) => errors.push(err.message),
    setTimeout: (callback, ms) => void timers.push({ callback, ms }),
  });
  t.after(() => mirror.stop());
  return { mirror, store, watches, finished, deletedBefore, timers, errors };
}

const DAY = 24 * 60 * 60e3;

test("requests finished three days ago are deleted daily", async (t) => {
  h.useTempRoot(t);
  const before = Date.now();
  const { mirror, deletedBefore, timers } = startListening(t);
  await mirror.idle();
  assert.strictEqual(deletedBefore.length, 1);
  const age = before - deletedBefore[0].getTime();
  assert.ok(age <= 3 * DAY && age > 3 * DAY - 10e3);
  assert.deepStrictEqual(
    timers.map(({ ms }) => ms),
    [DAY],
  );

  timers[0].callback();
  await mirror.idle();
  assert.strictEqual(deletedBefore.length, 2);
  assert.strictEqual(timers.length, 2);

  mirror.stop();
  timers[1].callback();
  await mirror.idle();
  assert.strictEqual(deletedBefore.length, 2);
  assert.strictEqual(timers.length, 2);
});

test("a listener that fails is started again after a minute", async (t) => {
  h.useTempRoot(t);
  const { mirror, watches, timers, errors } = startListening(t);
  await mirror.idle();
  assert.strictEqual(watches.length, 1);

  watches[0].onError(new Error("stream lost"));
  assert.deepStrictEqual(errors, ["stream lost"]);
  assert.strictEqual(watches.length, 1);
  const restart = timers.at(-1);
  assert.strictEqual(restart.ms, 60e3);
  restart.callback();
  assert.strictEqual(watches.length, 2);

  mirror.stop();
  assert.strictEqual(watches[1].isStopped, true);
});

test("a listener isn't started again once stopped", async (t) => {
  h.useTempRoot(t);
  const { mirror, watches, timers } = startListening(t);
  await mirror.idle();
  watches[0].onError(new Error("stream lost"));
  mirror.stop();
  timers.at(-1).callback();
  assert.strictEqual(watches.length, 1);
});

test("a listener that can't be started is tried again", async (t) => {
  h.useTempRoot(t);
  let attempts = 0;
  const { mirror, timers, errors } = startListening(t, {
    watchRequests() {
      if (++attempts === 1) throw new Error("no listener");
      return () => {};
    },
  });
  await mirror.idle();
  assert.deepStrictEqual(errors, ["no listener"]);
  timers.find(({ ms }) => ms === 60e3).callback();
  assert.strictEqual(attempts, 2);
});

test("failing request calls leave the mirroring alone", async (t) => {
  h.useTempRoot(t);
  const { gameId } = seed();
  const offline = async () => {
    throw new Error("offline");
  };
  const { mirror, store, watches, errors } = startListening(t, {
    interruptedRequests: offline,
    deleteRequestsBefore: offline,
  });
  await mirror.idle();
  assert.deepStrictEqual(store.calls, [
    ["writeGame", gameId, expected(gameId, "900")],
  ]);
  assert.strictEqual(watches.length, 1);
  assert.deepStrictEqual(errors, ["offline", "offline"]);
});

test("every interrupted request is rejected, though one has gone", async (t) => {
  h.useTempRoot(t);
  const finished = [];
  const { mirror, errors } = startListening(t, {
    interruptedRequests: async () => ["gone", "stuck"],
    async finishRequest(id, outcome) {
      if (id === "gone") throw new Error("No document to update");
      finished.push({ id, ...outcome });
    },
  });
  await mirror.idle();
  assert.deepStrictEqual(finished, [
    { id: "stuck", status: "rejected", reason: "Interrupted" },
  ]);
  assert.deepStrictEqual(errors, ["No document to update"]);
});

test("idle waits for a request being handled", async (t) => {
  h.useTempRoot(t);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { mirror, watches, finished } = startListening(t, {
    claimRequest: () => held,
  });
  await mirror.idle();
  watches[0].onRequest({ id: "r1", type: "move" });
  let isIdle = false;
  const idle = mirror.idle().then(() => (isIdle = true));
  await settle();
  assert.strictEqual(isIdle, false);

  release(true);
  await idle;
  // With no date, it's too old to carry out
  assert.deepStrictEqual(finished, [
    { id: "r1", status: "rejected", reason: "Expired" },
  ]);
});

test("stopping leaves no request waiting to be claimed", async (t) => {
  h.useTempRoot(t);
  const claims = [];
  const answers = [];
  const { mirror, watches } = startListening(t, {
    claimRequest: (id) => {
      claims.push(id);
      return new Promise((resolve) => answers.push(resolve));
    },
  });
  await mirror.idle();
  for (let i = 0; i < 12; i++) {
    watches[0].onRequest({ id: `r${i}`, type: "move" });
  }
  await settle();
  mirror.stop();
  answers.forEach((answer) => answer(false));
  await mirror.idle();
  assert.strictEqual(claims.length, 8);
});

test("a game taking over a channel marks those before it", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  const { mirror, store, errors } = startMirror(t);
  await mirror.idle();
  // Once at the start, for one missed by a restart
  assert.deepStrictEqual(store.marks, [`900 ${gameId}`]);

  // Its end asks again, which marks nothing new
  await resign.execute(h.interaction(channel, ann()));
  await mirror.idle();
  assert.deepStrictEqual(store.marks.slice(1), [`900 ${gameId}`]);

  await rematch.execute(h.interaction(channel, ann()));
  const second = util.getGameData({ channel }).gameId;
  await mirror.idle();
  assert.deepStrictEqual(store.marks.slice(2), [`900 ${second}`]);
  assert.deepStrictEqual(errors, []);
});

test("a cancelled game marks nothing, at the event", async (t) => {
  h.useTempRoot(t);
  const { channel } = seed();
  const { mirror, store, errors } = startMirror(t);
  await mirror.idle();
  const marked = store.marks.length;

  await end.execute(h.interaction(channel, ann()));
  emitGameChanged("900", "end", "1643099406110gone");
  await mirror.idle();
  assert.strictEqual(store.marks.length, marked);
  assert.deepStrictEqual(errors, []);
});

test("a cancelled game marks nothing at the start", async (t) => {
  h.useTempRoot(t);
  const { channel } = seed();
  // Its game.json still names it, but its PTN file is gone
  await end.execute(h.interaction(channel, ann()));
  const { mirror, store, errors } = startMirror(t);
  await mirror.idle();
  assert.deepStrictEqual(store.marks, []);
  assert.deepStrictEqual(errors, []);
});

test("the channel's current game is marked, whatever the event named", async (t) => {
  h.useTempRoot(t);
  const { gameId } = seed();
  const { mirror, store } = startMirror(t);
  emitGameChanged("900", "start", "1643099406110gone");
  emitGameChanged("901", "rematch", "1643099406110none");
  await mirror.idle();
  assert.deepStrictEqual([...new Set(store.marks)], [`900 ${gameId}`]);
});

test("a failed mark is retried", async (t) => {
  h.useTempRoot(t);
  seed();
  let attempts = 0;
  const store = fakeStore({
    async setNextGame() {
      if (++attempts === 1) throw new Error("offline");
    },
  });
  const { mirror, timers } = startMirror(t, { store });
  await settle();
  assert.strictEqual(timers.length, 1);
  timers[0]();
  await mirror.idle();
  assert.strictEqual(attempts, 2);
});

// A store that keeps which game came next as the real one does, with the
// writes of one game held back until released
function markingStore() {
  const games = new Map();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const store = fakeStore({
    async writeGame(gameId, { game }) {
      if (gameId === store.heldId) await held;
      games.set(gameId, game.discord);
    },
    async writeGameKeepingPlayers(gameId, { game }) {
      if (gameId === store.heldId) await held;
      const nextGameId = games.get(gameId)?.nextGameId;
      games.set(gameId, {
        ...game.discord,
        ...(nextGameId && { nextGameId }),
      });
    },
    async setNextGame(channelId, nextGameId) {
      for (const [id, discord] of games) {
        if (id === nextGameId || discord.nextGameId === nextGameId) continue;
        games.set(id, { ...discord, nextGameId });
      }
    },
  });
  return Object.assign(store, { games, release: () => release() });
}

async function rematched(channel) {
  await resign.execute(h.interaction(channel, ann()));
  await rematch.execute(h.interaction(channel, ann()));
  return util.getGameData({ channel }).gameId;
}

test("a write under way when the rematch starts doesn't undo the mark", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  const store = markingStore();
  const { mirror, errors } = startMirror(t, { store });
  await mirror.idle();

  store.heldId = gameId;
  await h.play(channel, ["a1"]);
  await settle();
  const second = await rematched(channel);
  await settle();
  assert.strictEqual(store.games.get(gameId).nextGameId, second);

  // The plain write lands after the mark
  store.release();
  await mirror.idle();
  assert.strictEqual(store.games.get(gameId).nextGameId, second);
  assert.ok(!store.games.get(second).nextGameId);
  assert.deepStrictEqual(errors, []);
});

test("a game first stored after the rematch is marked too", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed();
  const store = markingStore();
  store.heldId = gameId;
  const { mirror } = startMirror(t, { store });
  await settle();
  const second = await rematched(channel);
  await settle();
  store.release();
  await mirror.idle();
  assert.strictEqual(store.games.get(gameId).nextGameId, second);
});

test("a blind rematch marks nothing until it ends", async (t) => {
  h.useTempRoot(t);
  const { channel, gameId } = seed("900", { blind: true });
  const store = markingStore();
  const { mirror, errors } = startMirror(t, { store });
  const second = await rematched(channel);
  await mirror.idle();
  assert.ok(store.games.has(gameId));
  assert.ok(!store.games.get(gameId).nextGameId);

  await resign.execute(h.interaction(channel, ann()));
  await mirror.idle();
  assert.strictEqual(store.games.get(gameId).nextGameId, second);
  assert.deepStrictEqual(errors, []);
});

test("chat is listened for until the mirror stops", (t) => {
  h.useTempRoot(t);
  const events = [
    "messageCreate",
    "messageUpdate",
    "messageDelete",
    "messageDeleteBulk",
  ];
  for (const chat of [undefined, false]) {
    const client = Object.assign(new EventEmitter(), fakeClient());
    const mirror = mirrorModule.start(client, {
      config: { ...config, chat },
      store: fakeStore(),
      log: () => {},
    });
    const count = () => events.map((event) => client.listenerCount(event));
    const expected = chat === false ? 0 : 1;
    assert.deepStrictEqual(
      count(),
      events.map(() => expected),
    );
    assert.strictEqual(mirror.chat === null, chat === false);
    mirror.stop();
    assert.deepStrictEqual(count(), [0, 0, 0, 0]);
  }
});

test("stopping doesn't wait for the chat's retries", async (t) => {
  h.useTempRoot(t);
  const { channel } = seed();
  channel.guildId = "g1";
  const client = Object.assign(new EventEmitter(), fakeClient());
  const store = fakeStore();
  store.writeChat = async () => {
    throw new Error("offline");
  };
  const mirror = mirrorModule.start(client, {
    config: { ...config, chat: true },
    store,
    log: () => {},
    onError: () => {},
    setTimeout: () => {},
  });
  client.emit("messageCreate", {
    ...h.discordMessage(channel, ann(), "hi"),
    id: "1",
  });
  await settle();
  assert.strictEqual(mirror.stop(), undefined);
});

const HOUR = 60 * 60e3;
const seekConfig = { ...config, seeks: true };

// Keeps the seek documents as the real store does. `overrides` may fail a call.
function seekStore(documents = {}, overrides = {}) {
  const docs = new Map(Object.entries(documents));
  const cutoffs = [];
  return Object.assign(fakeStore(), {
    docs,
    cutoffs,
    async writeSeek(id, doc) {
      await overrides.writeSeek?.(id, doc);
      docs.set(id, doc);
    },
    async deleteSeek(id) {
      docs.delete(id);
    },
    async seekIds({ status, guildIds } = {}) {
      await overrides.seekIds?.();
      return [...docs]
        .filter(([, doc]) => !status || doc.status === status)
        .filter(([, doc]) => !guildIds || guildIds.includes(doc.guildId))
        .map(([id]) => id);
    },
    async deleteSeeksJoinedBefore(date) {
      cutoffs.push(date);
      for (const [id, doc] of docs) {
        if (doc.joinedAt < date) docs.delete(id);
      }
    },
  });
}

function startSeekMirror(t, store = seekStore(), options = {}) {
  const errors = [];
  const timers = [];
  const mirror = mirrorModule.start(fakeClient(), {
    config: seekConfig,
    store,
    log: () => {},
    onError: (err) => errors.push(err.message),
    setTimeout: (callback, ms) => void timers.push({ callback, ms }),
    ...options,
  });
  t.after(() => mirror.stop());
  return { mirror, store, errors, timers };
}

// The seeks module with nothing open, and a channel to post in
function seekWorld(t) {
  h.useTempRoot(t);
  seeks.load();
  const home = h.fakeChannel("500", "tak-challenges");
  home.guild = { members: { fetch: async () => ann() } };
  const client = { channels: { fetch: async () => home } };
  const post = async (params = { size: 5 }, member = ann()) =>
    (await seeks.post({ channel: home, member, params })).seek;
  return { home, client, post };
}

const seekDoc = (seek, params = { size: 5 }) => ({
  discordId: seek.posterId,
  name: seek.posterName,
  avatar: seek.posterAvatar,
  guildId: "g1",
  channelId: "500",
  messageId: seek.messageId,
  params,
  status: "open",
  createdAt: new Date(seek.createdAt),
  expiresAt: new Date(seek.expiresAt),
});

const madeSeek = (id, overrides = {}) => ({
  id,
  guildId: "g1",
  channelId: "500",
  messageId: "1",
  posterId: "111",
  posterName: "Ann",
  posterAvatar: "111.png",
  params: { size: 5 },
  isPublic: true,
  createdAt: Date.now(),
  expiresAt: Date.now() + HOUR,
  ...overrides,
});

test("a posted seek is mirrored; a blind or non-public one isn't", async (t) => {
  const { home, post } = seekWorld(t);
  const { mirror, store, errors } = startSeekMirror(t);
  const seek = await post({
    size: 6,
    komi: 2,
    color: "white",
    theme: "classic",
    blind: false,
  });
  await mirror.idle();
  assert.deepStrictEqual(
    [...store.docs],
    [[seek.id, seekDoc(seek, { size: 6, komi: 2, color: "white" })]],
  );

  await post({ size: 5, blind: true }, bob());
  home.permissionsFor = () => new PermissionsBitField();
  await post({ size: 5 }, h.fakeMember("333", "Cy"));
  // All three are open, though only the first is mirrored
  assert.strictEqual(seeks.all().length, 3);
  // Nor one in a server that isn't mirrored
  emitSeekChanged(madeSeek("elsewhere", { guildId: "g2" }), "posted");
  await mirror.idle();
  assert.deepStrictEqual([...store.docs.keys()], [seek.id]);
  assert.deepStrictEqual(errors, []);
});

test("a joined seek says who joined and which game, then is deleted an hour on", async (t) => {
  const { client, post } = seekWorld(t);
  const { mirror, store, errors, timers } = startSeekMirror(t);
  const seek = await post();
  await mirror.idle();

  const before = Date.now();
  const { gameId } = await seeks.join({ id: seek.id, member: bob(), client });
  await mirror.idle();
  const doc = store.docs.get(seek.id);
  assert.ok(doc.joinedAt >= before && doc.joinedAt <= new Date());
  assert.deepStrictEqual(doc, {
    ...seekDoc(seek),
    status: "joined",
    gameId,
    joinedName: "Bob",
    joinedAt: doc.joinedAt,
  });

  // At start, and every hour from then
  assert.strictEqual(store.cutoffs.length, 1);
  const hourly = timers.filter(({ ms }) => ms === HOUR);
  assert.strictEqual(hourly.length, 1);
  const now = doc.joinedAt.getTime() + HOUR + 1000;
  t.mock.method(Date, "now", () => now);
  hourly[0].callback();
  await mirror.idle();
  assert.strictEqual(store.cutoffs[1].getTime(), now - HOUR);
  assert.deepStrictEqual([...store.docs], []);
  assert.strictEqual(timers.filter(({ ms }) => ms === HOUR).length, 2);
  assert.deepStrictEqual(errors, []);
});

test("cancelled, expired and gone seeks are deleted", async (t) => {
  seekWorld(t);
  const { mirror, store, errors } = startSeekMirror(t);
  for (const kind of ["cancelled", "expired", "gone"]) {
    emitSeekChanged(madeSeek(kind), "posted");
    await mirror.idle();
    assert.ok(store.docs.has(kind));
    emitSeekChanged(madeSeek(kind), kind);
    await mirror.idle();
    assert.deepStrictEqual([...store.docs], []);
  }
  assert.deepStrictEqual(errors, []);
});

test("a seek joined after it was gone ends up joined", async (t) => {
  seekWorld(t);
  const { mirror, store } = startSeekMirror(t);
  emitSeekChanged(madeSeek("s1"), "gone");
  emitSeekChanged(madeSeek("s1", { gameId: "g", joinedName: "Bob" }), "joined");
  await mirror.idle();
  assert.strictEqual(store.docs.get("s1").status, "joined");
});

test("a failed seek write is retried with the newest state", async (t) => {
  seekWorld(t);
  let isOffline = true;
  const store = seekStore(
    {},
    {
      writeSeek() {
        if (isOffline) throw new Error("offline");
      },
    },
  );
  const { mirror, errors, timers } = startSeekMirror(t, store);
  emitSeekChanged(madeSeek("s1"), "posted");
  await settle();
  assert.deepStrictEqual(errors, ["offline"]);
  emitSeekChanged(madeSeek("s1"), "cancelled");
  isOffline = false;
  timers.find(({ ms }) => ms === 5e3).callback();
  await mirror.idle();
  assert.deepStrictEqual([...store.docs], []);
});

test("at start, the mirror is made to match the seeks on disk", async (t) => {
  const { post } = seekWorld(t);
  const open = await post();
  const blind = await post({ size: 5, blind: true }, bob());
  const joined = { status: "joined", guildId: "g1", joinedAt: new Date() };
  const old = { ...joined, joinedAt: new Date(Date.now() - 2 * HOUR) };
  const stored = { status: "open", guildId: "g1" };
  const store = seekStore({
    stale: stored,
    [blind.id]: stored,
    joined,
    old,
    // Another bot's, whose seeks aren't on this disk
    other: { status: "open", guildId: "g2" },
  });
  const { mirror, errors } = startSeekMirror(t, store);
  await mirror.idle();
  assert.deepStrictEqual(
    [...store.docs.keys()].sort(),
    [open.id, "joined", "other"].sort(),
  );
  assert.deepStrictEqual(store.docs.get(open.id), seekDoc(open));
  assert.deepStrictEqual(errors, []);
});

test("a seek changed while the start is checking isn't deleted", async (t) => {
  seekWorld(t);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const store = seekStore({}, { seekIds: () => held });
  const { mirror } = startSeekMirror(t, store);
  emitSeekChanged(madeSeek("s1", { gameId: "g", joinedName: "Bob" }), "joined");
  await settle();
  // As the query might find it, from before the join was written
  store.docs.set("s1", { ...store.docs.get("s1"), status: "open" });
  release();
  await mirror.idle();
  assert.ok(store.docs.has("s1"));
});

test("a failed seek query or tidy is reported, and no more", async (t) => {
  const { post } = seekWorld(t);
  const open = await post();
  const offline = async () => {
    throw new Error("offline");
  };
  const store = seekStore({}, { seekIds: offline });
  store.deleteSeeksJoinedBefore = offline;
  const { mirror, errors } = startSeekMirror(t, store);
  await mirror.idle();
  assert.deepStrictEqual(errors, ["offline", "offline"]);
  assert.ok(store.docs.has(open.id));
});

test("with seeks off, nothing is written", async (t) => {
  const { post } = seekWorld(t);
  await post();
  const before = gameEvents.listenerCount("seek");
  const store = seekStore({ stale: { status: "open", guildId: "g1" } });
  const { mirror, errors, timers } = startSeekMirror(t, store, { config });
  assert.strictEqual(gameEvents.listenerCount("seek"), before);
  await post({ size: 5 }, bob());
  await mirror.idle();
  assert.deepStrictEqual([...store.docs.keys()], ["stale"]);
  assert.deepStrictEqual(store.cutoffs, []);
  assert.deepStrictEqual(timers, []);
  assert.deepStrictEqual(errors, []);
});

test("stopping ends the listening for seeks", async (t) => {
  seekWorld(t);
  const before = gameEvents.listenerCount("seek");
  const { mirror, store, timers } = startSeekMirror(t);
  assert.strictEqual(gameEvents.listenerCount("seek"), before + 1);
  await mirror.idle();
  mirror.stop();
  assert.strictEqual(gameEvents.listenerCount("seek"), before);
  timers.find(({ ms }) => ms === HOUR).callback();
  await mirror.idle();
  assert.strictEqual(store.cutoffs.length, 1);
});

test("an error handler that throws is no unhandled failure of the seeks' work", async (t) => {
  seekWorld(t);
  const store = seekStore();
  store.deleteSeeksJoinedBefore = async () => {
    throw new Error("offline");
  };
  const { mirror } = startSeekMirror(t, store, {
    onError() {
      throw new Error("no logs");
    },
  });
  await mirror.idle();
});

test("the seeks file beside the channels' folders is no error to the start's scan", async (t) => {
  const { post } = seekWorld(t);
  await post();
  assert.ok(fs.existsSync(paths.seeksFile()));
  const errors = [];
  assert.deepStrictEqual(
    mirrorModule.findGames((err) => errors.push(err)),
    [],
  );
  assert.deepStrictEqual(errors, []);
});

test("the mirror's start sets the role seeks ping, mirrored or not", async (t) => {
  const { home, post } = seekWorld(t);
  home.guild.roles = { cache: new Map([["123", {}]]) };
  const { mirror } = startSeekMirror(t, seekStore(), {
    config: { ...seekConfig, seeks: false, seekPingRole: "123" },
  });
  await post();
  assert.match(home.sent[0].content, / <@&123>$/);
  mirror.stop();
  await post({ size: 5 }, h.fakeMember("222", "Bob"));
  assert.ok(!home.sent[1].content.includes("<@&"));
});

test("the role seeks ping is set though the store can't be opened", async (t) => {
  const { home, post } = seekWorld(t);
  home.guild.roles = { cache: new Map([["123", {}]]) };
  t.after(() => seeks.setPingRole(null));
  const errors = [];
  const mirror = mirrorModule.start(fakeClient(), {
    // Without credentials, or a store given, there's none to open
    config: { ...seekConfig, projectId: "demo-takbot", seekPingRole: "123" },
    log: () => {},
    onError: (err) => errors.push(err.message),
  });
  assert.strictEqual(mirror, null);
  assert.deepStrictEqual(errors, ["mirror.json: credentials is required"]);
  await post();
  assert.match(home.sent[0].content, / <@&123>$/);
});
