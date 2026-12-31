const test = require("node:test");
const assert = require("node:assert");
const h = require("./helpers");
const profiles = require("../mirror/profiles");
const mirrorModule = require("../mirror/index");

const game = (overrides = {}) => ({
  player1Id: "111",
  player2Id: "222",
  player1: "Ann",
  player2: "Bob",
  ...overrides,
});

// Records its writes as [discordId, profile]
function fakeStore(writeProfile = async () => {}) {
  const writes = [];
  return {
    writes,
    async writeProfile(discordId, profile) {
      await writeProfile(discordId, profile);
      writes.push([discordId, profile]);
    },
  };
}

// Each user's avatar is at avatars[id]; one not listed can't be fetched
function fakeClient(avatars = { 111: "ann.png", 222: "bob.png" }) {
  return {
    avatars,
    users: {
      async fetch(id) {
        if (!(id in avatars)) throw new Error(`Unknown user ${id}`);
        return {
          displayAvatarURL: ({ size }) => `${avatars[id]}?size=${size}`,
        };
      },
    },
  };
}

function setup({ store = fakeStore(), client = fakeClient() } = {}) {
  const errors = [];
  const sync = (data) =>
    profiles.sync(
      { store, client, onError: (err) => errors.push(err.message) },
      data,
    );
  return { store, client, errors, sync };
}

const ann = ["111", { name: "Ann", avatar: "ann.png?size=128" }];
const bob = ["222", { name: "Bob", avatar: "bob.png?size=128" }];

test("both players are written, with nothing but name and avatar", async () => {
  const { store, errors, sync } = setup();
  await sync(game());
  // So never connected, which is the web app's to set
  assert.deepStrictEqual(store.writes, [ann, bob]);
  assert.deepStrictEqual(errors, []);
});

test("an unchanged profile isn't written again", async () => {
  const { store, sync } = setup();
  await sync(game());
  await sync(game());
  assert.strictEqual(store.writes.length, 2);
});

test("a changed name or avatar is written again", async () => {
  const { store, client, sync } = setup();
  await sync(game());
  await sync(game({ player1: "Annie" }));
  client.avatars[222] = "new.png";
  await sync(game({ player1: "Annie" }));
  assert.deepStrictEqual(store.writes.slice(2), [
    ["111", { name: "Annie", avatar: "ann.png?size=128" }],
    ["222", { name: "Bob", avatar: "new.png?size=128" }],
  ]);
});

test("a game against oneself writes one profile", async () => {
  const { store, sync } = setup();
  await sync(game({ player2Id: "111", player2: "Ann" }));
  assert.deepStrictEqual(store.writes, [ann]);
});

test("a game with no player ids writes nothing", async () => {
  const { store, errors, sync } = setup();
  await sync({ player1: "Ann", player2: "Bob" });
  await sync(undefined);
  assert.deepStrictEqual(store.writes, []);
  assert.deepStrictEqual(errors, []);
});

test("a missing player is skipped", async () => {
  const { store, sync } = setup();
  await sync(game({ player1Id: undefined }));
  assert.deepStrictEqual(store.writes, [bob]);
});

test("a user that can't be fetched is written once, without an avatar", async () => {
  const { store, client, errors, sync } = setup({
    client: fakeClient({ 222: "bob.png" }),
  });
  await sync(game());
  await sync(game());
  assert.deepStrictEqual(store.writes, [["111", { name: "Ann" }], bob]);
  assert.deepStrictEqual(errors, ["Unknown user 111", "Unknown user 111"]);

  client.avatars[111] = "ann.png";
  await sync(game());
  assert.deepStrictEqual(store.writes.at(-1), ann);
});

test("a failed fetch keeps the avatar already written", async () => {
  const { store, client, sync } = setup();
  await sync(game());
  delete client.avatars[111];
  await sync(game());
  assert.strictEqual(store.writes.length, 2);
  await sync(game({ player1: "Annie" }));
  assert.deepStrictEqual(store.writes.at(-1), [
    "111",
    { name: "Annie", avatar: "ann.png?size=128" },
  ]);
});

test("a failed write is reported and tried again", async () => {
  let failures = 1;
  const { store, errors, sync } = setup({
    store: fakeStore(async () => {
      if (failures-- > 0) throw new Error("offline");
    }),
  });
  await sync(game());
  assert.deepStrictEqual(errors, ["offline"]);
  assert.deepStrictEqual(store.writes, [bob]);
  await sync(game());
  assert.deepStrictEqual(store.writes, [bob, ann]);
});

test("games synced at once write a player once", async () => {
  const { store, sync } = setup();
  await Promise.all([sync(game()), sync(game())]);
  assert.deepStrictEqual(store.writes, [ann, bob]);
});

test("the mirror writes a game's players after the game", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const order = [];
  const errors = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const mirror = mirrorModule.start(
    {
      ...fakeClient(),
      channels: { fetch: async () => ({ guildId: "g1", parentId: "p1" }) },
    },
    {
      config: {
        guilds: { g1: {} },
        requests: false,
        chat: false,
        seeks: false,
      },
      store: {
        collection: "t_gamesPublic",
        ongoingGames: async () => [],
        setNextGame: async () => {},
        writeGame: async () => order.push("game"),
        writeProfile: async (id) => {
          await held;
          order.push(id);
        },
      },
      log: () => {},
      onError: (err) => errors.push(err),
    },
  );
  t.after(() => mirror.stop());

  // A move is over while its profiles are still being written
  await h.play(channel, ["a1"]);
  release();
  await mirror.idle();
  assert.deepStrictEqual(order.slice(0, 3), ["game", "111", "222"]);
  assert.strictEqual(order.filter((entry) => entry !== "game").length, 2);
  assert.deepStrictEqual(errors, []);
});
