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

test("markChannelGone marks a game's channel gone", async () => {
  const store = openTestStore();
  const discord = { channelId: "1", exists: true };
  const written = documents({ discord });
  await store.writeGame("channel", written);
  await store.markChannelGone("channel");

  const { game } = await read("channel");
  assert.deepStrictEqual(game.discord, { channelId: "1", exists: false });
  assert.deepStrictEqual(game.state, written.game.state);
});

test("markChannelGone leaves a game without Discord alone", async () => {
  const store = openTestStore();
  await store.writeGame("imported", documents());
  await store.markChannelGone("imported");

  const { game } = await read("imported");
  assert.strictEqual(game.discord, null);
});

test("markChannelGone doesn't create a missing game", async () => {
  await openTestStore().markChannelGone("missing");
  assert.deepStrictEqual(await read("missing"), {
    game: undefined,
    root: undefined,
  });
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
