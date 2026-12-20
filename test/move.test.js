const test = require("node:test");
const assert = require("node:assert");
const util = require("../util");
const h = require("./helpers");

test("a player's move is applied and answered with the next turn", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await util.handleMove(
    h.discordMessage(channel, h.fakeMember("111", "Ann"), "a1"),
    "a1",
  );
  const game = util.getGameData({ channel });
  assert.strictEqual(game.tps, "x5/x5/x5/x5/2,x4 2 1");
  assert.strictEqual(game.hl, "a1");
  assert.strictEqual(channel.sent.length, 1);
  assert.match(channel.sent[0].content, /^a1 \| .*<@222>/);
  assert.strictEqual(channel.sent[0].files.length, 1);
});

const fs = require("fs");
const paths = require("../paths");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");

test("the wrong player is told so, privately", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const before = util.getGameData({ channel });
  const msg = h.replyingMessage(channel, bob(), "a1");
  await util.handleMove(msg, "a1");
  assert.deepStrictEqual(msg.replies, [
    { content: "You are not the active player.", ephemeral: true },
  ]);
  assert.strictEqual(channel.sent.length, 0);
  assert.strictEqual(util.getGameData({ channel }).tps, before.tps);
});

test("an illegal move is refused", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await h.play(channel, ["a1"]);
  const before = util.getGameData({ channel });
  const msg = h.replyingMessage(channel, bob(), "a1");
  await util.handleMove(msg, "a1");
  assert.deepStrictEqual(msg.replies, [
    { content: "Invalid move.", ephemeral: true },
  ]);
  const after = util.getGameData({ channel });
  assert.strictEqual(after.tps, before.tps);
  assert.strictEqual(after.hl, before.hl);
  assert.strictEqual(channel.sent.length, 1);
});

test("someone who isn't playing is ignored", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const before = util.getGameData({ channel });
  const msg = h.replyingMessage(channel, h.fakeMember("333", "Cy"), "a1");
  await util.handleMove(msg, "a1");
  assert.strictEqual(msg.replies.length, 0);
  assert.strictEqual(channel.sent.length, 0);
  assert.strictEqual(util.getGameData({ channel }).tps, before.tps);
});

test("a road ends the game", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel, { size: 3 });
  await h.play(channel, ["a3", "a1", "b1", "b3", "c1"]);
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  const end = channel.sent.find((m) => /Game Ended R-0/.test(m.content));
  assert.ok(end, "the game-end message was sent");
  assert.strictEqual(end.pinned, true);
  assert.ok(fs.readFileSync(paths.resultsFile(), "utf8").includes(", R-0"));
  assert.strictEqual(channel.name, "Ann-vs-Bob");
  assert.ok(
    fs
      .readFileSync(paths.ptnFile(game.gameId), "utf8")
      .includes('[Result "R-0"]'),
  );
});

test("comments on a move go into the PTN", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel);
  await util.handleMove(
    h.discordMessage(channel, ann(), "a1 {nice}"),
    "a1 {nice}",
  );
  assert.ok(
    fs.readFileSync(paths.ptnFile(game.gameId), "utf8").includes("a1 {nice}"),
  );
});
