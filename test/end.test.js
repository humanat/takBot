const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const ann = () => h.fakeMember("111", "Ann");
const end = require("../commands/end");

test("a player ends the game and its PTN file is deleted", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel);
  assert.strictEqual(fs.existsSync(paths.ptnFile(game.gameId)), true);
  const ix = h.interaction(channel, ann());
  await end.execute(ix);
  assert.strictEqual(
    ix.replies[0].content,
    "The game in this channel has been removed.",
  );
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  assert.strictEqual(fs.existsSync(paths.ptnFile(game.gameId)), false);
  assert.strictEqual(channel.name, "Ann-vs-Bob");
});

test("ending a game with moves links to the unfinished game", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await h.play(channel, ["a1"]);
  const ix = h.interaction(channel, ann());
  await end.execute(ix);
  assert.match(
    ix.replies[0].content,
    /^The game in this channel has been removed\.\nHere's a link to the unfinished game:\n<https:\/\/ptn\.ninja\//,
  );
});

test("a non-player can't end the game", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel);
  const ix = h.interaction(channel, h.fakeMember("333", "Cy"));
  await end.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    { content: "Only the previous players may end the game.", ephemeral: true },
  ]);
  assert.strictEqual(util.isGameOngoing({ channel }), true);
  assert.strictEqual(fs.existsSync(paths.ptnFile(game.gameId)), true);
});
