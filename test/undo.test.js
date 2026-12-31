const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const undo = require("../commands/undo");
const { createRemoteMessage, runRemote } = require("../remote");

const remote = (channel, member) => createRemoteMessage({ channel, member });

test("the last mover undoes their move", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel);
  const start = util.getGameData({ channel });
  await h.play(channel, ["a1"]);
  const ix = h.interaction(channel, ann());
  await undo.execute(ix);
  const after = util.getGameData({ channel });
  assert.strictEqual(after.tps, start.tps);
  assert.strictEqual(after.hl, undefined);
  assert.match(ix.replies[0].content, /^Undo complete!\n/);
  assert.doesNotMatch(
    fs.readFileSync(paths.ptnFile(game.gameId), "utf8"),
    /\sa1\b/,
  );
});

test("the opponent can't undo the move", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await h.play(channel, ["a1"]);
  const before = util.getGameData({ channel });
  const ix = h.interaction(channel, bob());
  await undo.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    { content: "You cannot undo your opponent's move.", ephemeral: true },
  ]);
  const after = util.getGameData({ channel });
  assert.strictEqual(after.tps, before.tps);
  assert.strictEqual(after.hl, "a1");
});

test("there's nothing to undo at the start", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, ann());
  await undo.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    { content: "There's nothing to undo.", ephemeral: true },
  ]);
});

const UNDONE =
  "Undo complete!\nYour turn 1, <@111>.\nType a valid move in [PTN](<https://ustak.org/portable-tak-notation/>) to play.";

test("a remote undo is posted as one in Discord, and pings nobody: the turn is their own", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await h.play(channel, ["a1"]);
  await runRemote((m) => undo.execute(m), remote(channel, ann()));
  const post = channel.sent.at(-1);
  // Exactly what /undo posts in Discord
  assert.strictEqual(post.content, UNDONE);
  assert.deepStrictEqual(post.allowedMentions, { users: [] });
});

test("an undo through Discord is posted as before", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await h.play(channel, ["a1"]);
  const ix = h.interaction(channel, ann());
  await undo.execute(ix);
  assert.deepStrictEqual(Object.keys(ix.replies[0]), ["content", "files"]);
  assert.strictEqual(ix.replies[0].content, UNDONE);
});
