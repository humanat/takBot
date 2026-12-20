const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const tak = require("../commands/tak");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const client = { user: { id: "999" } };

const EDGE_REFUSAL =
  "Invalid move: in this opening, the first flat can't go on an edge.";

async function start(t) {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const ix = h.interaction(home, ann());
  ix.options = h.options({
    opponent: bob(),
    color: 1,
    size: 5,
    opening: "no-edge swap",
  });
  await tak.execute(ix, client);
  return { home, ix, thread: home.createdThreads[0] };
}

test("/tak starts a game with the No-Edge Swap opening", async (t) => {
  const { ix, thread } = await start(t);
  assert.deepStrictEqual(ix.replies, [
    { content: `<#${thread.id}>`, ephemeral: false },
  ]);
  const game = util.getGameData({ channel: thread });
  assert.strictEqual(game.opening, "no-edge swap");
  const ptnDir = path.join(paths.getRoot(), "ptn");
  const [file] = fs.readdirSync(ptnDir);
  assert.match(
    fs.readFileSync(path.join(ptnDir, file), "utf8"),
    /\[Opening "no-edge swap"\]/,
  );
});

test("the first flat can't go on an edge", async (t) => {
  const { thread } = await start(t);
  const before = util.getGameData({ channel: thread }).tps;
  for (const square of ["a1", "c1", "e3", "b5"]) {
    const msg = h.replyingMessage(thread, ann(), square);
    await util.handleMove(msg, square);
    assert.deepStrictEqual(
      msg.replies,
      [{ content: EDGE_REFUSAL, ephemeral: true }],
      square,
    );
  }
  assert.strictEqual(util.getGameData({ channel: thread }).tps, before);
  assert.strictEqual(thread.sent.length, 1);
});

test("the first flat can go off the edge, and the second anywhere", async (t) => {
  const { thread } = await start(t);
  await util.handleMove(h.discordMessage(thread, ann(), "c3"), "c3");
  assert.strictEqual(util.getGameData({ channel: thread }).hl, "c3");
  await util.handleMove(h.discordMessage(thread, bob(), "a1"), "a1");
  const game = util.getGameData({ channel: thread });
  assert.strictEqual(game.hl, "a1");
  assert.strictEqual(game.tps, "x5/x5/x2,2,x2/x5/1,x4 1 2");
  assert.strictEqual(thread.sent.length, 3);
});
