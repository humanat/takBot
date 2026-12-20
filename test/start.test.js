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
