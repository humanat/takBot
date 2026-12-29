const { test, before } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const paths = require("../../paths");
const util = require("../../util");
const h = require("../helpers");
const resign = require("../../commands/resign");
const rematch = require("../../commands/rematch");
const { syncGame } = require("../../mirror/index");
const { importHistory } = require("../../mirror/import");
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

const HEADER =
  '[Player1 "ann"][Player2 "bob"][Size "6"][Komi "0"][Opening "swap"]';
const IDS = ["16430994061108f8e", "1643099406120aaaa"];

const writePtn = (gameId) =>
  fs.writeFileSync(paths.ptnFile(gameId), `${HEADER} a6 f1 d4 a6> Sc5 b6- 0-R`);

const run = (store) =>
  importHistory({ store, log: () => {}, sleep: async () => {} });

// Every document of the collection, by path
async function everything(collection) {
  const documents = {};
  for (const game of (await db.collection(collection).get()).docs) {
    const root = await game.ref.collection("branches").doc("root").get();
    documents[game.id] = { game: game.data(), root: root.data() };
  }
  return documents;
}

test("a game never stored is created with no channel, only once", async (t) => {
  h.useTempRoot(t);
  IDS.forEach(writePtn);
  const store = openStore({ projectId, collectionPrefix: "i_" });

  assert.deepStrictEqual((await run(store)).imported, IDS);
  const first = await everything("i_gamesPublic");
  assert.deepStrictEqual(Object.keys(first), IDS);
  assert.strictEqual(first[IDS[0]].game.discord, null);
  assert.strictEqual(first[IDS[0]].root.plies.length, 6);

  assert.deepStrictEqual((await run(store)).imported, IDS);
  assert.deepStrictEqual(await everything("i_gamesPublic"), first);
});

test("importing over a mirrored game keeps its players and channel", async (t) => {
  h.useTempRoot(t);
  const client = {
    channels: { fetch: async () => ({ guildId: "g1", parentId: "500" }) },
    users: h.fakeUsers(),
  };
  const config = { projectId, collectionPrefix: "l_", guilds: { g1: {} } };
  const store = openStore(config);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const { gameId } = h.seedGame(channel, { flatCounts: false });
  const sync = () =>
    syncGame({ store, config, client }, { channelId: "900", gameId });

  await h.play(channel, ["a1", "e5"]);
  await sync();
  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  await sync();
  // The rematch takes the channel's metadata away from the first game
  await rematch.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  assert.notStrictEqual(util.getGameData({ channel }).gameId, gameId);
  const mirrored = (await everything("l_gamesPublic"))[gameId];
  assert.strictEqual(mirrored.game.discord.exists, true);

  assert.deepStrictEqual((await run(store)).imported, [gameId]);
  const imported = (await everything("l_gamesPublic"))[gameId];
  assert.deepStrictEqual(imported.game.config, mirrored.game.config);
  assert.deepStrictEqual(imported.game.config.discordIds, ["111", "222"]);
  assert.strictEqual(imported.game.config.flatCounts, false);
  assert.deepStrictEqual(imported.game.discord, mirrored.game.discord);
  assert.deepStrictEqual(imported.root.plies, mirrored.root.plies);
});
