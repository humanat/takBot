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
