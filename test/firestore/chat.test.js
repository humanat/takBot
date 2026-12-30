const { test, before } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const util = require("../../util");
const h = require("../helpers");
const resign = require("../../commands/resign");
const rematch = require("../../commands/rematch");
const { start } = require("../../mirror/index");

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

// A mirror listening to a client, over one seeded game's thread
function setup(t, collectionPrefix, config) {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const { gameId } = h.seedGame(channel);
  channel.isThread = () => true;
  channel.messages = { fetch: async () => new Map() };
  channel.guildId = "g1";
  const client = Object.assign(new EventEmitter(), {
    channels: { fetch: async () => channel },
    users: h.fakeUsers(),
  });
  const errors = [];
  const mirror = start(client, {
    config: {
      projectId,
      collectionPrefix,
      guilds: { g1: {} },
      requests: false,
      ...config,
    },
    log: () => {},
    onError: (err) => errors.push(err.message),
  });
  t.after(() => mirror.stop());

  const message = (content, fields) => ({
    ...h.discordMessage(channel, h.fakeMember("111", "Ann"), content),
    id: "1000",
    guildId: "g1",
    ...fields,
  });
  const stored = async () =>
    (await db.collection(`${collectionPrefix}chat`).doc("1000").get()).data();
  return { channel, gameId, client, mirror, errors, message, stored };
}

test("a thread's chat is mirrored, edited and deleted", async (t) => {
  const { gameId, client, mirror, errors, message, stored } = setup(t, "l_");

  const first = message("helo");
  client.emit("messageCreate", first);
  await mirror.idle();
  assert.strictEqual((await stored()).text, "helo");
  assert.strictEqual((await stored()).gameId, gameId);

  const second = message("hello", { editedTimestamp: Date.now() });
  client.emit("messageUpdate", first, second);
  await mirror.idle();
  assert.strictEqual((await stored()).text, "hello");

  client.emit("messageDelete", second);
  await mirror.idle();
  assert.strictEqual(await stored(), undefined);
  assert.deepStrictEqual(errors, []);
});

test("with chat off, none is mirrored", async (t) => {
  const { client, mirror, message, stored } = setup(t, "f_", { chat: false });
  assert.strictEqual(mirror.chat, null);
  client.emit("messageCreate", message("hi"));
  await mirror.idle();
  assert.strictEqual(await stored(), undefined);
});

test("after stop, a message stores nothing", async (t) => {
  const { client, mirror, message, stored } = setup(t, "p_");
  await mirror.idle();
  mirror.stop();
  client.emit("messageCreate", message("hi"));
  await mirror.idle();
  assert.strictEqual(await stored(), undefined);
});

test("a rematch marks the game it takes over from", async (t) => {
  const { channel, gameId, mirror, errors } = setup(t, "m_");
  await mirror.idle();
  const ann = h.fakeMember("111", "Ann");
  await resign.execute(h.interaction(channel, ann));
  await rematch.execute(h.interaction(channel, ann));
  const second = util.getGameData({ channel }).gameId;
  await mirror.idle();

  const discord = async (id) =>
    (await db.collection("m_gamesPublic").doc(id).get()).get("discord");
  assert.strictEqual((await discord(gameId)).nextGameId, second);
  assert.ok(!("nextGameId" in (await discord(second))));
  assert.deepStrictEqual(errors, []);
});
