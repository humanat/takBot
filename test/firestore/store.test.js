const { test, before } = require("node:test");
const assert = require("node:assert");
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

function openTestStore(collectionPrefix = "t_") {
  return openStore({ projectId, collectionPrefix });
}

function documents({ discord = null, plies = ["a1", "f6", "c3"] } = {}) {
  const createdAt = new Date("2026-01-02T03:04:05.678Z");
  return {
    game: {
      source: "takbot",
      state: { tps: "x6/x6/x6/x6/x6/x6 1 1", plyIndex: plies.length },
      discord,
      createdAt,
      updatedAt: createdAt,
    },
    root: {
      parent: null,
      plies: plies.map((ply, index) => ({ index, ply })),
      createdAt,
      updatedAt: createdAt,
    },
  };
}

async function read(gameId, collection = "t_gamesPublic") {
  const game = db.collection(collection).doc(gameId);
  const [gameSnapshot, rootSnapshot] = await db.getAll(
    game,
    game.collection("branches").doc("root"),
  );
  return { game: gameSnapshot.data(), root: rootSnapshot.data() };
}

test("writeGame writes the game and its root branch", async () => {
  const store = openTestStore();
  assert.strictEqual(store.collection, "t_gamesPublic");

  const written = documents();
  await store.writeGame("written", written);

  const { game, root } = await read("written");
  assert.strictEqual(game.source, "takbot");
  assert.deepStrictEqual(game.createdAt.toDate(), written.game.createdAt);
  assert.strictEqual(game.createdAt.constructor.name, "Timestamp");
  assert.deepStrictEqual(root.plies, written.root.plies);
});

test("writeGame replaces what was there", async () => {
  const store = openTestStore();
  await store.writeGame("replaced", documents());
  await store.writeGame("replaced", documents({ plies: ["a1"] }));

  const { root } = await read("replaced");
  assert.deepStrictEqual(root.plies, [{ index: 0, ply: "a1" }]);
});

test("writeGame leaves out an undefined field", async () => {
  const store = openTestStore();
  const written = documents();
  written.game.state.result = undefined;
  await store.writeGame("undefined-field", written);

  const { game } = await read("undefined-field");
  assert.ok(!("result" in game.state));
  assert.strictEqual(game.state.plyIndex, 3);
});

test("writeGameKeepingPlayers keeps only the stored players", async () => {
  const store = openTestStore();
  const first = documents({ plies: ["a1"] });
  first.game.config = { discordIds: ["111", "222"], playerNames: ["A", "B"] };
  await store.writeGame("kept", first);

  const second = documents({ discord: { channelId: "9", exists: true } });
  second.game.config = { discordIds: [null, null], playerNames: ["C", "D"] };
  await store.writeGameKeepingPlayers("kept", second);

  const { game, root } = await read("kept");
  assert.deepStrictEqual(game.config, {
    discordIds: ["111", "222"],
    playerNames: ["C", "D"],
  });
  assert.deepStrictEqual(game.state, second.game.state);
  assert.deepStrictEqual(game.discord, second.game.discord);
  assert.deepStrictEqual(root.plies, second.root.plies);
  // What it was given is left as it was
  assert.deepStrictEqual(second.game.config.discordIds, [null, null]);
});

test("writeGameKeepingPlayers keeps the stored board preferences", async () => {
  const store = openTestStore();
  const first = documents();
  first.game.config = {
    discordIds: ["111", "222"],
    flatCounts: false,
    showRoads: false,
  };
  await store.writeGame("prefs", first);

  const second = documents({ discord: { channelId: "9", exists: true } });
  second.game.config = { discordIds: [null, null] };
  await store.writeGameKeepingPlayers("prefs", second);
  assert.deepStrictEqual((await read("prefs")).game.config, first.game.config);
});

test("writeGameKeepingPlayers keeps a stored channel, as gone", async () => {
  const store = openTestStore();
  const discord = { guildId: "g1", channelId: "9", exists: true };
  const first = documents({ discord, plies: ["a1"] });
  first.game.config = { discordIds: ["111", "222"] };
  await store.writeGame("kept-channel", first);

  const second = documents();
  second.game.config = { discordIds: [null, null] };
  await store.writeGameKeepingPlayers("kept-channel", second);
  const { game, root } = await read("kept-channel");
  assert.deepStrictEqual(game.discord, { ...discord, exists: false });
  assert.deepStrictEqual(game.config, first.game.config);
  assert.deepStrictEqual(root.plies, second.root.plies);
});

test("writeGameKeepingPlayers leaves out a new game with no channel", async () => {
  const written = documents();
  written.game.config = { discordIds: [null, null] };
  await openTestStore().writeGameKeepingPlayers("never-stored", written);
  assert.deepStrictEqual(await read("never-stored"), {
    game: undefined,
    root: undefined,
  });
});

test("writeGameKeepingPlayers writes a new game as given", async () => {
  const written = documents({ discord: { channelId: "9", exists: true } });
  written.game.config = { discordIds: [null, null] };
  await openTestStore().writeGameKeepingPlayers("kept-new", written);

  const { game, root } = await read("kept-new");
  assert.deepStrictEqual(game.config, written.game.config);
  assert.deepStrictEqual(root.plies, written.root.plies);
});

test("markChannelGone marks every game in the channel", async () => {
  const store = openTestStore();
  const written = documents({
    discord: { guildId: "g1", channelId: "gone", exists: true },
  });
  await store.writeGame("channel-1", written);
  await store.writeGame("channel-2", written);
  await store.markChannelGone("gone");

  for (const gameId of ["channel-1", "channel-2"]) {
    const { game, root } = await read(gameId);
    assert.deepStrictEqual(game.discord, {
      guildId: "g1",
      channelId: "gone",
      exists: false,
    });
    assert.deepStrictEqual(game.state, written.game.state);
    assert.deepStrictEqual(game.updatedAt.toDate(), written.game.updatedAt);
    assert.deepStrictEqual(root.plies, written.root.plies);
  }
  // Again, with none left to mark
  await store.markChannelGone("gone");
});

test("markChannelGone leaves other games alone", async () => {
  const store = openTestStore();
  const discord = { channelId: "other", exists: true };
  await store.writeGame("imported", documents());
  await store.writeGame("elsewhere", documents({ discord }));
  await store.markChannelGone("gone-too");

  assert.strictEqual((await read("imported")).game.discord, null);
  assert.deepStrictEqual((await read("elsewhere")).game.discord, discord);
});

test("markChannelGone doesn't create anything", async () => {
  await openTestStore("empty_").markChannelGone("missing");
  const { size } = await db.collection("empty_gamesPublic").get();
  assert.strictEqual(size, 0);
});

test("deleteGame removes both documents, more than once", async () => {
  const store = openTestStore();
  await store.writeGame("deleted", documents());
  await store.deleteGame("deleted");
  assert.deepStrictEqual(await read("deleted"), {
    game: undefined,
    root: undefined,
  });
  await store.deleteGame("deleted");
});

test("prefixes keep their games apart", async () => {
  const plain = openTestStore("");
  const prefixed = openTestStore("t_");
  assert.strictEqual(plain.collection, "gamesPublic");

  await plain.writeGame("plain", documents());
  await prefixed.writeGame("prefixed", documents());

  assert.ok((await read("plain", "gamesPublic")).game);
  assert.ok((await read("prefixed", "t_gamesPublic")).game);
  assert.strictEqual((await read("plain", "t_gamesPublic")).game, undefined);
  assert.strictEqual((await read("prefixed", "gamesPublic")).game, undefined);
});

test("ongoingGames lists the unfinished games that have a channel", async () => {
  const store = openTestStore("o1_");
  assert.deepStrictEqual(await store.ongoingGames(), []);

  const discord = { guildId: "g1", channelId: "9", exists: true };
  for (const [gameId, hasEnded, options] of [
    ["ongoing", false, { discord }],
    ["ended", true, { discord }],
    ["no-channel", false, {}],
  ]) {
    const written = documents(options);
    written.game.state.hasEnded = hasEnded;
    await store.writeGame(gameId, written);
  }
  assert.deepStrictEqual(await store.ongoingGames(), [
    { gameId: "ongoing", channelId: "9", guildId: "g1" },
  ]);
});

test("seeks are written, listed and deleted under the prefix", async () => {
  const store = openTestStore("k1_");
  const collection = db.collection("k1_seeks");
  const createdAt = new Date("2026-01-02T03:04:05.678Z");
  const open = { status: "open", guildId: "g1", createdAt, name: "Ann" };
  const joined = (joinedAt) => ({
    ...open,
    status: "joined",
    gameId: "g",
    joinedAt,
  });
  assert.deepStrictEqual(await store.seekIds(), []);

  await store.writeSeek("open", { ...open, extra: true });
  // Set, not merged
  await store.writeSeek("open", open);
  await store.writeSeek("other", { ...open, guildId: "g2" });
  await store.writeSeek("old", joined(new Date("2026-01-02T00:00:00Z")));
  await store.writeSeek("new", joined(new Date("2026-01-02T02:00:00Z")));

  const stored = (await collection.doc("open").get()).data();
  assert.deepStrictEqual(stored.createdAt.toDate(), createdAt);
  assert.strictEqual(stored.createdAt.constructor.name, "Timestamp");
  assert.strictEqual("extra" in stored, false);
  assert.deepStrictEqual((await store.seekIds()).sort(), [
    "new",
    "old",
    "open",
    "other",
  ]);
  assert.deepStrictEqual(
    await store.seekIds({ status: "open", guildIds: ["g1"] }),
    ["open"],
  );

  await store.deleteSeeksJoinedBefore(new Date("2026-01-02T01:00:00Z"));
  assert.deepStrictEqual((await store.seekIds()).sort(), [
    "new",
    "open",
    "other",
  ]);
  await store.deleteSeek("open");
  await store.deleteSeek("never-written");
  assert.deepStrictEqual((await store.seekIds()).sort(), ["new", "other"]);
});
