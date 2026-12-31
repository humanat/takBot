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

test("the board shown after an undo is the image its move first had, marks and all", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const theme = util.getTheme({ channel });
  await h.play(channel, ["a1"]);
  // As handleMove draws it: the move played from the position before
  const played = util.drawBoard(util.getGameData({ channel }), theme, "e5!");
  await h.play(channel, ["e5!", "b1"]);
  await undo.execute(h.interaction(channel, ann()));

  const game = util.getGameData({ channel });
  assert.strictEqual(game.hl, "e5!");
  const shown = util.drawBoard(game, theme);
  assert.ok(shown.toBuffer().equals(played.toBuffer()));
  assert.strictEqual(shown.filename, played.filename);
  assert.strictEqual(shown.id, played.id);
  // The position alone, as it used to be drawn, has no mark
  const { before, ...alone } = game;
  assert.ok(!util.drawBoard(alone, theme).toBuffer().equals(shown.toBuffer()));
  // Never stored with the game
  const stored = JSON.parse(
    fs.readFileSync(
      require("path").join(paths.channelDir(channel.id), "meta", "game.json"),
      "utf8",
    ),
  );
  assert.ok(!("before" in stored));
});
