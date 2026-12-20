const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const draw = require("../commands/draw");

test("an offer is recorded", async (t) => {
  h.useTempRoot(t);
  const logged = t.mock.method(console, "error", () => {});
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
  assert.strictEqual(logged.mock.callCount(), 0);
});

const DERIVED = ["tps", "hl", "turnMarker", "moveNumber"];
const storedGame = (channel) =>
  JSON.parse(
    fs.readFileSync(
      require("path").join(paths.channelDir(channel.id), "meta", "game.json"),
      "utf8",
    ),
  );

test("an offer saves only the offer, not the board position, in the metadata", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await draw.execute(h.interaction(channel, ann()));
  const stored = storedGame(channel);
  assert.strictEqual(stored.drawOffer.playerId, "111");
  for (const key of DERIVED) assert.ok(!(key in stored), key);
});

test("an accepted draw can be rematched", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const first = h.seedGame(channel);
  await draw.execute(h.interaction(channel, ann()));
  await draw.execute(h.interaction(channel, bob()));
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  const ix = h.interaction(channel, ann());
  await require("../commands/rematch").execute(ix);
  const game = util.getGameData({ channel });
  assert.notStrictEqual(game.gameId, first.gameId);
  assert.strictEqual(game.player1Id, "222");
  assert.strictEqual(game.player2Id, "111");
  assert.strictEqual(util.isGameOngoing({ channel }), true);
  assert.match(ix.replies[0].content, /^Your turn 1, <@222>\./);
});

test("a game whose metadata already carries board fields ends and rematches cleanly", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  // What older draw offers left behind in a live game.
  const file = require("path").join(
    paths.channelDir(channel.id),
    "meta",
    "game.json",
  );
  const stored = storedGame(channel);
  Object.assign(stored, {
    tps: "x5/x5/x5/x5/x5 1 1",
    hl: "a1",
    turnMarker: "1",
    moveNumber: 1,
  });
  fs.writeFileSync(file, JSON.stringify(stored));
  await draw.execute(h.interaction(channel, ann()));
  await draw.execute(h.interaction(channel, bob()));
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  const ix = h.interaction(channel, bob());
  await require("../commands/rematch").execute(ix);
  assert.match(ix.replies[0].content, /^Your turn 1, <@222>\./);
  assert.strictEqual(util.isGameOngoing({ channel }), true);
  assert.strictEqual(util.getGameData({ channel }).player1Id, "222");
});

test("the opponent accepting at the same position ends the game", async (t) => {
  h.useTempRoot(t);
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
