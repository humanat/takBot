const { test, before, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const { EventEmitter } = require("node:events");
const { setTimeout: sleep } = require("timers/promises");
const paths = require("../../paths");
const h = require("../helpers");
const { start } = require("../../mirror/index");
const { parsePtn } = require("../../mirror/ptn");
const seeks = require("../../seeks");

const projectId = "demo-takbot";
// discordLinks is shared by every test file, so no other may use these
const ANN = "720000000000000001";
const BOB = "720000000000000002";
const config = {
  projectId,
  collectionPrefix: "w_",
  guilds: { g1: { homeChannelId: "500" } },
};
let db;

before(async () => {
  // Without the emulator these would write to a real project
  assert.ok(
    process.env.FIRESTORE_EMULATOR_HOST,
    "run these with npm run test:firestore",
  );
  const { initializeApp } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  db = getFirestore(initializeApp({ projectId }));
  await db.collection("discordLinks").doc(ANN).set({ uid: "u-ann" });
  await db.collection("discordLinks").doc(BOB).set({ uid: "u-bob" });
});

// A request left by one test would be taken up by the next one's mirror
beforeEach(async () => {
  const { docs } = await db.collection("w_requests").get();
  await Promise.all(docs.map(({ ref }) => ref.delete()));
});

const requestRef = (id) => db.collection("w_requests").doc(id);

const moveRequest = (gameId, fields) => ({
  type: "move",
  uid: "u-ann",
  discordId: ANN,
  gameId,
  payload: { ply: "a1", plyIndex: 0 },
  createdAt: new Date(),
  status: "pending",
  ...fields,
});

// Ann and Bob, a home channel, and a game of theirs in a thread
function setup(t) {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const { gameId } = h.seedGame(channel, { player1Id: ANN, player2Id: BOB });
  const members = new Map(
    [
      [ANN, "Ann"],
      [BOB, "Bob"],
    ].map(([id, name]) => [id, h.fakeMember(id, name)]),
  );
  const client = {
    channels: {
      async fetch(id) {
        const found = [home, channel, ...home.createdThreads].find(
          (each) => each.id === id,
        );
        if (!found) throw new Error("Unknown Channel");
        return Object.assign(found, { guildId: "g1", parentId: "500" });
      },
    },
    guilds: {
      fetch: async () => ({
        members: { fetch: async ({ user }) => members.get(user) },
      }),
    },
    users: h.fakeUsers(),
  };
  return { gameId, client };
}

async function startMirror(t, client, overrides = {}) {
  const errors = [];
  const mirror = start(client, {
    config: { ...config, chat: false, ...overrides },
    log: () => {},
    onError: (err) => errors.push(err),
  });
  t.after(() => mirror.stop());
  await mirror.idle();
  return { mirror, errors };
}

// The request once takBot has answered it
async function answered(id) {
  for (let tries = 0; tries < 500; tries++) {
    const data = (await requestRef(id).get()).data();
    if (!["pending", "handling"].includes(data.status)) return data;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${id}`);
}

const plies = (gameId) =>
  parsePtn(fs.readFileSync(paths.ptnFile(gameId), "utf8")).plies.map(
    ({ ply }) => ply,
  );

const mirroredGame = (gameId) =>
  db.collection("w_gamesPublic").doc(gameId).get();

const mirroredPlies = async (gameId) => {
  const root = db.doc(`w_gamesPublic/${gameId}/branches/root`);
  return (await root.get()).data().plies.map(({ ply }) => ply);
};

test("a move requested while takBot listens is played", async (t) => {
  const { gameId, client } = setup(t);
  const { mirror, errors } = await startMirror(t, client);
  assert.deepStrictEqual(await mirroredPlies(gameId), []);

  await requestRef("move").set(moveRequest(gameId));
  const request = await answered("move");
  await mirror.idle();

  assert.strictEqual(request.status, "done");
  assert.ok(request.handledAt);
  assert.deepStrictEqual(plies(gameId), ["a1"]);
  assert.deepStrictEqual(await mirroredPlies(gameId), ["a1"]);
  assert.deepStrictEqual(errors, []);
});

test("a new game requested is started and mirrored", async (t) => {
  const { client } = setup(t);
  const { mirror, errors } = await startMirror(t, client);

  await requestRef("new").set(
    moveRequest(null, {
      type: "newGame",
      payload: { opponentId: BOB, color: "white", size: 5 },
    }),
  );
  const request = await answered("new");
  await mirror.idle();

  assert.strictEqual(request.status, "done");
  assert.strictEqual((await mirroredGame(request.result.gameId)).exists, true);
  assert.deepStrictEqual(errors, []);
});

test("a new game requested after a finished one follows it in its thread", async (t) => {
  const { gameId: first, client } = setup(t);
  const { mirror, errors } = await startMirror(t, client);

  await requestRef("resign").set(
    moveRequest(first, { type: "resign", payload: { plyIndex: 0 } }),
  );
  assert.strictEqual((await answered("resign")).status, "done");
  await mirror.idle();

  await requestRef("again").set(
    moveRequest(first, {
      type: "newGame",
      payload: { opponentId: BOB, size: 6 },
    }),
  );
  const request = await answered("again");
  await mirror.idle();

  assert.strictEqual(request.status, "done");
  const { gameId, channelId } = request.result;
  assert.strictEqual(channelId, "900");
  assert.notStrictEqual(gameId, first);
  assert.strictEqual((await mirroredGame(gameId)).exists, true);
  assert.strictEqual(
    (await mirroredGame(first)).get("discord.nextGameId"),
    gameId,
  );
  assert.deepStrictEqual(errors, []);
});

test("a seek posted, mirrored, joined by request, and its game mirrored", async (t) => {
  const { client } = setup(t);
  seeks.load();
  const home = await client.channels.fetch("500");
  home.guild = await client.guilds.fetch("g1");
  const { mirror, errors } = await startMirror(t, client);
  const seekDoc = async (id) =>
    (await db.collection("w_seeks").doc(id).get()).data();

  await requestRef("post").set(
    moveRequest(null, { type: "newGame", payload: { size: 5 } }),
  );
  const posted = await answered("post");
  await mirror.idle();
  assert.strictEqual(posted.status, "done");
  const { seekId } = posted.result;
  const open = await seekDoc(seekId);
  assert.strictEqual(open.status, "open");
  assert.strictEqual(open.discordId, ANN);
  assert.strictEqual(open.messageId, posted.result.messageId);

  await requestRef("join").set(
    moveRequest(null, {
      type: "joinSeek",
      uid: "u-bob",
      discordId: BOB,
      payload: { seekId },
    }),
  );
  const joined = await answered("join");
  await mirror.idle();
  assert.strictEqual(joined.status, "done");
  const { gameId } = joined.result;
  assert.strictEqual((await mirroredGame(gameId)).exists, true);
  const taken = await seekDoc(seekId);
  assert.strictEqual(taken.status, "joined");
  assert.strictEqual(taken.gameId, gameId);
  assert.strictEqual(taken.joinedName, "Bob");
  assert.deepStrictEqual(errors, []);
});

test("a chat requested is posted and mirrored", async (t) => {
  const { gameId, client } = setup(t);
  const id = "730000000000000001";
  const channel = await client.channels.fetch("900");
  const home = await client.channels.fetch("500");
  Object.assign(channel, {
    isThread: () => true,
    parent: home,
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => new Map() },
  });
  const posted = [];
  home.fetchWebhooks = async () =>
    new Map([
      [
        "1",
        {
          owner: { id: "999" },
          token: "secret",
          async send(options) {
            posted.push(options);
            return {
              id,
              channelId: options.threadId,
              createdTimestamp: Date.now(),
              cleanContent: options.content,
              attachments: new Map(),
            };
          },
        },
      ],
    ]);
  const members = await client.guilds.fetch("g1");
  const ann = await members.members.fetch({ user: ANN });
  ann.displayAvatarURL = () => "ann.png";
  ann.isCommunicationDisabled = () => false;
  Object.assign(client, {
    user: { id: "999" },
    on: EventEmitter.prototype.on,
    off: EventEmitter.prototype.off,
  });
  const chat = db.collection("w_chat").doc(id);
  await chat.delete();
  const { mirror, errors } = await startMirror(t, client, { chat: true });

  await requestRef("chat").set(
    moveRequest(gameId, { type: "chat", payload: { text: "gg" } }),
  );
  const request = await answered("chat");
  await mirror.idle();

  assert.strictEqual(request.status, "done");
  assert.strictEqual(posted.length, 1);
  const { createdAt, ...stored } = (await chat.get()).data();
  assert.ok(createdAt);
  assert.deepStrictEqual(stored, {
    gameId,
    channelId: "900",
    discordId: ANN,
    name: "Ann",
    avatar: "ann.png",
    text: "gg",
    content: "gg",
    editedAt: null,
    plyIndex: 0,
    via: "app",
  });
  assert.deepStrictEqual(errors, []);
});

test("starting puts right the requests a restart or a delay left", async (t) => {
  const { gameId, client } = setup(t);
  const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60e3);
  await requestRef("crashed").set(moveRequest(gameId, { status: "handling" }));
  await requestRef("late").set(
    moveRequest(gameId, { createdAt: new Date(Date.now() - 6 * 60e3) }),
  );
  await requestRef("old").set({ status: "done", handledAt: daysAgo(4) });
  await requestRef("recent").set({ status: "done", handledAt: daysAgo(2) });

  const { mirror, errors } = await startMirror(t, client);
  const late = await answered("late");
  await mirror.idle();

  assert.strictEqual(late.status, "rejected");
  assert.strictEqual(late.reason, "Expired");
  const crashed = (await requestRef("crashed").get()).data();
  assert.strictEqual(crashed.status, "rejected");
  assert.strictEqual(crashed.reason, "Interrupted");
  assert.ok(crashed.handledAt);
  assert.deepStrictEqual(plies(gameId), []);
  assert.strictEqual((await requestRef("old").get()).exists, false);
  assert.strictEqual((await requestRef("recent").get()).exists, true);
  assert.deepStrictEqual(errors, []);
});

test("with requests off, nothing is listened for", async (t) => {
  const { gameId, client } = setup(t);
  const { mirror, errors } = await startMirror(t, client, { requests: false });

  await requestRef("ignored").set(moveRequest(gameId));
  await sleep(1000);
  await mirror.idle();

  assert.strictEqual(
    (await requestRef("ignored").get()).get("status"),
    "pending",
  );
  assert.deepStrictEqual(plies(gameId), []);
  assert.deepStrictEqual(errors, []);
});
