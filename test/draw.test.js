const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const draw = require("../commands/draw");

// KNOWN TAKBOT BUG, pinned as it is today: recording a draw offer calls
// saveGameData(interaction, { gameData }) with no tps, so writing the board
// state file fails with a TypeError that saveGameData catches and logs. The
// offer itself is saved first and works. Silence the log and hand back the
// mock so a test can check what was logged.
function expectSaveGameDataErrors(t) {
  return t.mock.method(console, "error", () => {});
}

test("an offer is recorded", async (t) => {
  h.useTempRoot(t);
  const logged = expectSaveGameDataErrors(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, ann());
  await draw.execute(ix);
  const game = util.getGameData({ channel });
  assert.deepStrictEqual(game.drawOffer, { playerId: "111", tps: game.tps });
  assert.strictEqual(
    ix.replies[0].content,
    "<@111> offers a draw. <@222>, use `/draw` to accept.",
  );
  assert.strictEqual(util.isGameOngoing({ channel }), true);
  assert.strictEqual(logged.mock.callCount(), 1);
  assert.strictEqual(logged.mock.calls[0].arguments[0].name, "TypeError");
});

test("the opponent accepting at the same position ends the game", async (t) => {
  h.useTempRoot(t);
  expectSaveGameDataErrors(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await draw.execute(h.interaction(channel, ann()));
  const ix = h.interaction(channel, bob());
  await draw.execute(ix);
  assert.match(ix.replies[0].content, /^Draw accepted! Game Ended 1\/2-1\/2/);
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  assert.ok(fs.readFileSync(paths.resultsFile(), "utf8").includes(", 1/2-1/2"));
  assert.strictEqual(channel.name, "Ann-vs-Bob");
});

test("a move in between clears the offer", async (t) => {
  h.useTempRoot(t);
  expectSaveGameDataErrors(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await draw.execute(h.interaction(channel, ann()));
  await h.play(channel, ["a1"]);
  assert.strictEqual(util.getGameData({ channel }).drawOffer, undefined);
  // Bob's /draw is now a fresh offer, not an acceptance.
  const ix = h.interaction(channel, bob());
  await draw.execute(ix);
  assert.strictEqual(util.isGameOngoing({ channel }), true);
  assert.strictEqual(util.getGameData({ channel }).drawOffer.playerId, "222");
  assert.match(ix.replies[0].content, /^<@222> offers a draw\./);
});

test("offering twice is refused, privately", async (t) => {
  h.useTempRoot(t);
  expectSaveGameDataErrors(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await draw.execute(h.interaction(channel, ann()));
  const ix = h.interaction(channel, ann());
  await draw.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    {
      content:
        "You've already offered a draw. Waiting for your opponent to accept with `/draw`.",
      ephemeral: true,
    },
  ]);
  assert.strictEqual(util.isGameOngoing({ channel }), true);
});

test("a game against oneself draws at once", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Ann");
  h.seedGame(channel, { player2Id: "111", player2: "Ann" });
  const ix = h.interaction(channel, ann());
  await draw.execute(ix);
  assert.match(ix.replies[0].content, /^Draw accepted! Game Ended 1\/2-1\/2/);
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  assert.ok(fs.readFileSync(paths.resultsFile(), "utf8").includes(", 1/2-1/2"));
});
