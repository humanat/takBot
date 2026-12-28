const { test, before } = require("node:test");
const assert = require("node:assert");
const util = require("../../util");
const h = require("../helpers");
const { createRemoteMessage, runRemote } = require("../../remote");
const { startGame } = require("../../commands/tak");
const undo = require("../../commands/undo");
const resign = require("../../commands/resign");
const { buildGame } = require("../../mirror/build");
const { start } = require("../../mirror");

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
  };
  const mirror = start(client, {
    config: { projectId, collectionPrefix: "s_", guilds: { g1: {} } },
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
