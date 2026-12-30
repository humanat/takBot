const { test, before } = require("node:test");
const assert = require("node:assert");
const util = require("../../util");
const h = require("../helpers");
const { createRemoteMessage, runRemote } = require("../../remote");
const { startGame } = require("../../commands/tak");
const undo = require("../../commands/undo");
const rematch = require("../../commands/rematch");
const resign = require("../../commands/resign");
const { buildGame } = require("../../mirror/build");
const { start, syncGame } = require("../../mirror/index");
const { openStore } = require("../../mirror/store");

const projectId = "demo-takbot";
let db;

before(() => {
  // Without the emulator these would write to a real project
  assert.ok(
    process.env.FIRESTORE_EMULATOR_HOST,
    "run these with npm run test:firestore",
  );
  const { initializeApp } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  db = getFirestore(initializeApp({ projectId }));
});

// A document's dates as milliseconds, whether Dates or Timestamps
function comparable(data) {
  const time = (date) => (date.toDate ? date.toDate() : date).getTime();
  return {
    ...data,
    createdAt: time(data.createdAt),
    updatedAt: time(data.updatedAt),
  };
}

test("a game played in Discord is in Firestore", async (t) => {
  h.useTempRoot(t);
  const client = {
    channels: { fetch: async () => ({ guildId: "g1", parentId: "500" }) },
    users: h.fakeUsers(),
  };
  const mirror = start(client, {
    config: {
      projectId,
      collectionPrefix: "s_",
      guilds: { g1: {} },
      chat: false,
    },
    log: () => {},
  });
  t.after(() => mirror.stop());

  const ann = h.fakeMember("111", "Ann");
  const bob = h.fakeMember("222", "Bob");
  const home = h.fakeChannel("500", "tak-challenges");
  const { gameId } = await runRemote(
    (msg) => startGame(msg, bob, { color: "white", size: 5, komi: 2 }),
    createRemoteMessage({ channel: home, member: ann }),
  );
  const channel = home.createdThreads[0];

  async function check(plies, result) {
    await mirror.idle();
    const ref = db.collection("s_gamesPublic").doc(gameId);
    const [game, root] = await db.getAll(
      ref,
      ref.collection("branches").doc("root"),
    );
    const built = buildGame({
      gameId,
      channelId: channel.id,
      discord: {
        guildId: "g1",
        channelId: channel.id,
        parentId: "500",
        exists: true,
      },
    });
    assert.deepStrictEqual(comparable(game.data()), comparable(built.game));
    assert.deepStrictEqual(comparable(root.data()), comparable(built.root));
    assert.deepStrictEqual(
      root.data().plies.map(({ ply }) => ply),
      plies,
    );
    assert.strictEqual(game.data().state.result, result);
  }

  await check([], "");
  await h.play(channel, ["a1", "e5 {hello}"]);
  await check(["a1", "e5"], "");
  await undo.execute(h.interaction(channel, bob));
  await check(["a1"], "");
  await resign.execute(h.interaction(channel, ann));
  await check(["a1"], "0-1");
  assert.strictEqual(util.isGameOngoing({ channel }), false);
});

test("games before a rematch end, keep their players and lose their channel", async (t) => {
  h.useTempRoot(t);
  const client = {
    channels: { fetch: async () => ({ guildId: "g1", parentId: "500" }) },
    users: h.fakeUsers(),
  };
  const config = {
    projectId,
    collectionPrefix: "r_",
    guilds: { g1: {} },
    chat: false,
  };
  const store = openStore(config);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const { gameId } = h.seedGame(channel);
  const sync = (id) =>
    syncGame({ store, config, client }, { channelId: "900", gameId: id });
  const stored = async (id) =>
    (await db.collection("r_gamesPublic").doc(id).get()).data();

  await h.play(channel, ["a1", "e5"]);
  await sync(gameId);
  assert.strictEqual((await stored(gameId)).state.hasEnded, false);

  // The end isn't written before the rematch starts
  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  await rematch.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  const second = util.getGameData({ channel }).gameId;
  await sync(second);
  await sync(gameId);

  const old = await stored(gameId);
  assert.strictEqual(old.state.hasEnded, true);
  assert.strictEqual(old.state.result, "0-1");
  assert.strictEqual(old.tags.result, "0-1");
  assert.deepStrictEqual(old.config.discordIds, ["111", "222"]);
  assert.strictEqual(old.discord.exists, true);
  assert.deepStrictEqual((await stored(second)).config.discordIds, [
    "222",
    "111",
  ]);

  // The channel is deleted during the rematch
  util.removeChannelFolder(channel);
  await sync(second);
  assert.strictEqual(await stored(second), undefined);
  assert.strictEqual((await stored(gameId)).discord.exists, false);
});

test("an ending that wasn't written survives its channel's deletion", async (t) => {
  h.useTempRoot(t);
  const client = {
    channels: { fetch: async () => ({ guildId: "g1", parentId: "500" }) },
    users: h.fakeUsers(),
  };
  const config = {
    projectId,
    collectionPrefix: "d_",
    guilds: { g1: {} },
    chat: false,
  };
  const store = openStore(config);
  const ann = h.fakeMember("111", "Ann");

  // One game is stored while it's played, the other never is
  const games = ["900", "901"].map((channelId) => {
    const channel = h.fakeChannel(channelId, "Ann-🆚-Bob");
    const { gameId } = h.seedGame(channel, { flatCounts: false });
    const sync = () =>
      syncGame({ store, config, client }, { channelId, gameId });
    const read = async () => {
      const ref = db.collection("d_gamesPublic").doc(gameId);
      const [game, root] = await db.getAll(
        ref,
        ref.collection("branches").doc("root"),
      );
      return { game: game.data(), root: root.data() };
    };
    return { channel, sync, read };
  });
  const [stored, unstored] = games;
  await h.play(stored.channel, ["a1", "e5"]);
  await stored.sync();

  for (const { channel, sync } of games) {
    await resign.execute(h.interaction(channel, ann));
    util.removeChannelFolder(channel);
    await sync();
  }

  const { game, root } = await stored.read();
  assert.strictEqual(game.state.hasEnded, true);
  assert.strictEqual(game.state.result, "0-1");
  assert.deepStrictEqual(game.config.discordIds, ["111", "222"]);
  assert.strictEqual(game.config.flatCounts, false);
  assert.deepStrictEqual(game.discord, {
    guildId: "g1",
    channelId: "900",
    parentId: "500",
    exists: false,
  });
  assert.strictEqual(root.plies.length, 2);
  assert.deepStrictEqual(await unstored.read(), {
    game: undefined,
    root: undefined,
  });
});

test("starting puts right the stored games a restart left ongoing", async (t) => {
  h.useTempRoot(t);
  const client = {
    channels: { fetch: async () => ({ guildId: "g1", parentId: "500" }) },
    users: h.fakeUsers(),
  };
  const config = {
    projectId,
    collectionPrefix: "o_",
    guilds: { g1: {} },
    chat: false,
  };
  const store = openStore(config);
  const ann = h.fakeMember("111", "Ann");
  const read = async (id) => {
    const ref = db.collection("o_gamesPublic").doc(id);
    const root = await ref.collection("branches").doc("root").get();
    return { game: (await ref.get()).data(), root: root.data() };
  };

  // Both are stored while they're played, and then the mirror isn't running
  const [lost, rematched] = ["900", "901"].map((channelId) => {
    const channel = h.fakeChannel(channelId, "Ann-🆚-Bob");
    const { gameId } = h.seedGame(channel, {
      flatCounts: false,
      scratchboard: false,
    });
    return { channel, channelId, gameId };
  });
  for (const { channel, channelId, gameId } of [lost, rematched]) {
    await h.play(channel, ["a1", "e5"]);
    await syncGame({ store, config, client }, { channelId, gameId });
    assert.strictEqual((await read(gameId)).game.state.hasEnded, false);
  }
  util.removeChannelFolder(lost.channel);
  await resign.execute(h.interaction(rematched.channel, ann));
  await rematch.execute(h.interaction(rematched.channel, ann));

  const errors = [];
  const mirror = start(client, {
    config,
    log: () => {},
    onError: (err) => errors.push(err),
  });
  t.after(() => mirror.stop());
  await mirror.idle();

  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(await read(lost.gameId), {
    game: undefined,
    root: undefined,
  });
  const { game } = await read(rematched.gameId);
  assert.strictEqual(game.state.hasEnded, true);
  assert.strictEqual(game.state.result, "0-1");
  assert.deepStrictEqual(game.config.discordIds, ["111", "222"]);
  assert.strictEqual(game.config.flatCounts, false);
  assert.strictEqual(game.config.stackCounts, true);
  // Written without its game.json, it keeps its scratch board off
  assert.strictEqual(game.config.scratchboard, false);
  const second = util.getGameData({ channel: rematched.channel }).gameId;
  assert.strictEqual((await read(second)).game.state.hasEnded, false);
});

test("starting leaves another server's ongoing game as it is", async (t) => {
  h.useTempRoot(t);
  const client = {
    channels: { fetch: async () => ({ guildId: "g2", parentId: "500" }) },
    users: h.fakeUsers(),
  };
  const config = {
    projectId,
    collectionPrefix: "g_",
    guilds: { g2: {} },
    chat: false,
  };
  const store = openStore(config);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const { gameId } = h.seedGame(channel);
  await syncGame({ store, config, client }, { channelId: "900", gameId });
  const ref = db.collection("g_gamesPublic").doc(gameId);
  const stored = (await ref.get()).data();
  assert.strictEqual(stored.state.hasEnded, false);

  // Another bot, with no files for the game, sharing the collection
  util.removeChannelFolder(channel);
  const errors = [];
  const mirror = start(client, {
    config: { ...config, guilds: { g1: {} } },
    log: () => {},
    onError: (err) => errors.push(err),
  });
  t.after(() => mirror.stop());
  await mirror.idle();
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual((await ref.get()).data(), stored);
  const root = await ref.collection("branches").doc("root").get();
  assert.strictEqual(root.exists, true);
});

test("a player's profile is written, and stays connected", async (t) => {
  h.useTempRoot(t);
  const avatars = { 111: "ann.png", 222: "bob.png" };
  const client = {
    channels: { fetch: async () => ({ guildId: "g1", parentId: "500" }) },
    users: {
      fetch: async (id) => ({ displayAvatarURL: () => avatars[id] }),
    },
  };
  const config = {
    projectId,
    collectionPrefix: "p_",
    guilds: { g1: {} },
    chat: false,
  };
  const store = openStore(config);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const { gameId } = h.seedGame(channel);
  const sync = () =>
    syncGame({ store, config, client }, { channelId: "900", gameId });
  const profile = db.collection("p_profiles").doc("111");

  await sync();
  const first = (await profile.get()).data();
  assert.deepStrictEqual(Object.keys(first).sort(), [
    "avatar",
    "name",
    "updatedAt",
  ]);
  assert.strictEqual(first.name, "Ann");
  assert.strictEqual(first.avatar, "ann.png");

  // As the web app does when the account is linked
  await profile.set({ connected: true }, { merge: true });
  avatars[111] = "new.png";
  await sync();
  const second = (await profile.get()).data();
  assert.strictEqual(second.avatar, "new.png");
  assert.strictEqual(second.connected, true);
});

test("a stored avatar survives a sync whose fetch fails", async (t) => {
  h.useTempRoot(t);
  let fetchFails = false;
  const client = {
    channels: { fetch: async () => ({ guildId: "g1", parentId: "500" }) },
    users: {
      fetch: async (id) => {
        if (fetchFails) throw new Error(`Unknown user ${id}`);
        return { displayAvatarURL: () => "ann.png" };
      },
    },
  };
  const config = {
    projectId,
    collectionPrefix: "a_",
    guilds: { g1: {} },
    chat: false,
  };
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const { gameId } = h.seedGame(channel);
  const errors = [];
  // A store of its own remembers nothing written, as after a restart
  const sync = () =>
    syncGame(
      {
        store: openStore(config),
        config,
        client,
        onError: (err) => errors.push(err.message),
      },
      { channelId: "900", gameId },
    );
  const profile = db.collection("a_profiles").doc("111");

  await sync();
  assert.strictEqual((await profile.get()).data().avatar, "ann.png");
  await profile.set({ name: "Old" }, { merge: true });
  fetchFails = true;
  await sync();
  assert.deepStrictEqual(errors, ["Unknown user 111", "Unknown user 222"]);
  const stored = (await profile.get()).data();
  assert.strictEqual(stored.name, "Ann");
  assert.strictEqual(stored.avatar, "ann.png");
});
