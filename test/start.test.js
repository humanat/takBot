const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");
const { createRemoteMessage, runRemote } = require("../remote");
const tak = require("../commands/tak");

const { startGame } = tak;
const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");

function remoteStart(home, params) {
  const msg = createRemoteMessage({ channel: home, member: ann() });
  return runRemote((m) => startGame(m, bob(), params), msg);
}

test("a remote start makes a thread, adds both players and posts the first board", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const out = await remoteStart(home, { color: "white", size: 6, komi: 2 });
  const thread = home.createdThreads[0];
  assert.strictEqual(thread.name, "Ann-🆚-Bob");
  assert.deepStrictEqual(thread.addedMembers, ["111", "222"]);
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.channelId, thread.id);
  const game = util.getGameData({ channel: thread });
  assert.strictEqual(game.gameId, out.gameId);
  assert.strictEqual(game.size, 6);
  assert.strictEqual(game.komi, 2);
  assert.strictEqual(thread.sent.length, 1);
});

test("choosing black puts the starter in the second seat", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await remoteStart(home, { color: "black" });
  const game = util.getGameData({ channel: home.createdThreads[0] });
  assert.strictEqual(game.player1Id, "222");
  assert.strictEqual(game.player2Id, "111");
});

test("a bad size, komi or opening is a rejection", async (t) => {
  h.useTempRoot(t);
  const cases = [
    [{ size: 9 }, "Invalid board size."],
    [{ komi: 5 }, "Invalid komi."],
    [{ opening: "x" }, "Invalid opening."],
  ];
  for (const [params, error] of cases) {
    const home = h.fakeChannel("500", "tak-challenges");
    assert.deepStrictEqual(await remoteStart(home, params), {
      ok: false,
      error,
    });
    assert.strictEqual(home.createdThreads.length, 0);
  }
});

test("a thread that can't be made leaves nothing behind", async (t) => {
  h.useTempRoot(t);
  t.mock.method(console, "error", () => {});
  const home = h.fakeChannel("500", "tak-challenges");
  home.threads.create = () => {
    throw new Error("no threads");
  };
  const out = await remoteStart(home, {});
  assert.deepStrictEqual(out, {
    ok: false,
    error: "I wasn't able to create a new channel.",
  });
  assert.deepStrictEqual(fs.readdirSync(path.join(paths.getRoot(), "ptn")), []);
});

test("/tak still starts a game from its options", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const ix = h.interaction(home, ann());
  ix.options = h.options({ opponent: bob(), size: 5 });
  await tak.execute(ix, { user: { id: "999" } });
  assert.strictEqual(home.createdThreads.length, 1);
  assert.strictEqual(
    util.getGameData({ channel: home.createdThreads[0] }).size,
    5,
  );
});

test("a remote start with invalid parameters is rejected before anything is made", async (t) => {
  h.useTempRoot(t);
  const cases = [
    ["a missing opponent", null, {}, "Invalid opponent"],
    [
      "a bot opponent",
      { id: "999", displayName: "takBot", bot: true },
      {},
      "Sorry, I don't know how to play yet. I just facilitate games. Challenge someone else!",
    ],
    [
      "an inactive interval that isn't a choice",
      bob(),
      { inactiveInterval: 1000 },
      "Invalid inactive-interval.",
    ],
    ["negative caps", bob(), { caps: -1 }, "Invalid caps."],
    ["fewer than 3 flats", bob(), { flats: 0 }, "Invalid flats."],
    ["fractional caps1", bob(), { caps1: 1.5 }, "Invalid caps1."],
    ["too few flats2", bob(), { flats2: 2 }, "Invalid flats2."],
    [
      "a komi that isn't a multiple of 0.5",
      bob(),
      { komi: 0.3 },
      "Invalid komi.",
    ],
    ["a color that isn't one", bob(), { color: "red" }, "Invalid color."],
    ["a bad highlight", bob(), { highlight: "bold" }, "Invalid highlight."],
    ["a non-boolean toggle", bob(), { blind: "yes" }, "Invalid blind."],
  ];
  for (const [label, opponent, params, error] of cases) {
    const home = h.fakeChannel("500", "tak-challenges");
    const msg = createRemoteMessage({ channel: home, member: ann() });
    const out = await runRemote((m) => startGame(m, opponent, params), msg);
    assert.deepStrictEqual(out, { ok: false, error }, label);
    assert.strictEqual(home.createdThreads.length, 0, label);
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(paths.getRoot(), "ptn")), []);
});

test("a remote start with every option set to a valid, non-default value succeeds", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const out = await remoteStart(home, {
    color: "black",
    size: 5,
    komi: -1.5,
    opening: "no-swap",
    caps: 2,
    flats: 20,
    caps1: 1,
    flats1: 18,
    caps2: 0,
    flats2: 15,
    inactiveInterval: 6048e5,
    highlight: "none",
    flatCounts: false,
    stackCounts: false,
    showRoads: false,
    scratchboard: false,
    blind: true,
  });
  assert.strictEqual(out.ok, true);
  const game = util.getGameData({ channel: home.createdThreads[0] });
  assert.strictEqual(game.komi, -1.5);
  assert.strictEqual(game.opening, "no-swap");
  assert.strictEqual(game.inactiveInterval, 6048e5);
  assert.strictEqual(game.flats2, 15);
});

const firstPost = (nextId) =>
  `Your turn 1, <@${nextId}>.\nType a valid move in [PTN](<https://ustak.org/portable-tak-notation/>) to play.`;

test("a remote start says who started it, and pings only the next player", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await remoteStart(home, { color: "black" });
  const thread = home.createdThreads[0];
  const post = thread.sent.at(-1);
  assert.strictEqual(
    post.content,
    `Ann started a game from PTN Ninja. ${firstPost("222")}`,
  );
  assert.deepStrictEqual(post.allowedMentions, { users: ["222"] });
  assert.deepStrictEqual(home.sent, [
    {
      content: `Ann started a game from PTN Ninja. <#${thread.id}>`,
      files: [],
      pinned: false,
      allowedMentions: { users: [] },
    },
  ]);
});

test("a game started through Discord is posted as before", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const ix = h.interaction(home, ann());
  ix.options = h.options({ opponent: bob(), color: 1 });
  await tak.execute(ix, { user: { id: "999" } });
  const thread = home.createdThreads[0];
  assert.deepStrictEqual(ix.replies, [
    { content: `<#${thread.id}>`, ephemeral: false },
  ]);
  assert.strictEqual(thread.sent[0].content, firstPost("111"));
  assert.strictEqual(thread.sent[0].allowedMentions, undefined);
});

test("a remote start refuses a guild member who is a bot", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const opponent = h.fakeMember("999", "takBot");
  opponent.user.bot = true;
  const msg = createRemoteMessage({ channel: home, member: ann() });
  assert.deepStrictEqual(
    await runRemote((m) => startGame(m, opponent, {}), msg),
    {
      ok: false,
      error:
        "Sorry, I don't know how to play yet. I just facilitate games. Challenge someone else!",
    },
  );
  assert.strictEqual(home.createdThreads.length, 0);
});

test("a size that isn't whole, or a TPS that isn't text, is a rejection", async (t) => {
  h.useTempRoot(t);
  for (const [params, error] of [
    [{ size: 5.5 }, "Invalid board size."],
    [{ tps: 5 }, "Invalid TPS notation"],
  ]) {
    const home = h.fakeChannel("500", "tak-challenges");
    assert.deepStrictEqual(await remoteStart(home, params), {
      ok: false,
      error,
    });
    assert.strictEqual(home.createdThreads.length, 0);
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(paths.getRoot(), "ptn")), []);
});

test("a remote start can say what happened and ping the poster", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const msg = createRemoteMessage({
    channel: home,
    member: h.fakeMember("1", "Ann"),
  });
  await startGame(
    msg,
    bob(),
    { color: "black" },
    { did: (poster) => `Bob joined ${poster}'s game.`, alsoPing: ["1"] },
  );
  const thread = home.createdThreads[0];
  const post = thread.sent[0];
  assert.strictEqual(
    post.content,
    `Bob joined <@1>'s game. ${firstPost("222")}`,
  );
  assert.deepStrictEqual(post.allowedMentions, { users: ["1", "222"] });
  // The pointer to the thread pings nobody, so names the poster plainly
  assert.strictEqual(
    home.sent[0].content,
    `Bob joined Ann's game. <#${thread.id}>`,
  );
  assert.deepStrictEqual(home.sent[0].allowedMentions, { users: [] });
});

test("a remote post pings each id once, the author only when asked", () => {
  const msg = createRemoteMessage({
    channel: h.fakeChannel("500"),
    member: h.fakeMember("1", "Ann"),
  });
  const users = (next, alsoPing) =>
    util.remotePost(msg, "text", next, null, alsoPing).allowedMentions.users;
  assert.deepStrictEqual(users("1"), []);
  assert.deepStrictEqual(users("1", ["1"]), ["1"]);
  assert.deepStrictEqual(users("2", ["2"]), ["2"]);
  assert.deepStrictEqual(users(null, ["1", "1"]), ["1"]);
});

test("the pointer to a new thread comes before the players are added for /tak, after for a remote start", async (t) => {
  for (const isRemote of [false, true]) {
    await t.test(isRemote ? "remote" : "/tak", async (t) => {
      h.useTempRoot(t);
      const home = h.fakeChannel("500", "tak-challenges");
      const order = [];
      const create = home.threads.create;
      home.threads.create = (options) => {
        const thread = create(options);
        thread.members.add = (id) => order.push(id);
        return thread;
      };
      const msg = isRemote
        ? createRemoteMessage({ channel: home, member: ann() })
        : h.interaction(home, ann());
      const target = isRemote ? home : msg;
      const method = isRemote ? "send" : "reply";
      const post = target[method];
      target[method] = function (payload) {
        order.push("pointer");
        return post.call(this, payload);
      };
      await startGame(msg, bob(), { color: "white" });
      assert.deepStrictEqual(
        order,
        isRemote ? ["111", "222", "pointer"] : ["pointer", "111", "222"],
      );
    });
  }
});

test("a /tak whose players can't be added keeps its thread, as before", async (t) => {
  h.useTempRoot(t);
  t.mock.method(console, "error", () => {});
  const home = h.fakeChannel("500", "tak-challenges");
  const create = home.threads.create;
  home.threads.create = (options) => {
    const thread = create(options);
    thread.members.add = async () => {
      throw h.discordError(50001);
    };
    return thread;
  };
  await startGame(h.interaction(home, ann()), bob(), {});
  assert.strictEqual(home.createdThreads[0].deleted, false);
});
