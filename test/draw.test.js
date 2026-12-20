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

// What older draw offers left behind in a live game's metadata.
function injectLeftovers(channel) {
  const file = require("path").join(
    paths.channelDir(channel.id),
    "meta",
    "game.json",
  );
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...storedGame(channel),
      tps: "x5/x5/x5/x5/x5 1 1",
      hl: "a1",
      turnMarker: "1",
      moveNumber: 7,
    }),
  );
}

const CLEAN_FIRST_POST =
  "Your turn 1, <@222>.\nType a valid move in [PTN](<https://ustak.org/portable-tak-notation/>) to play.";

test("a game with leftover board fields in its metadata, ended by resigning, rematches with a clean first post", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  injectLeftovers(channel);
  await require("../commands/resign").execute(h.interaction(channel, ann()));
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  const ix = h.interaction(channel, bob());
  await require("../commands/rematch").execute(ix);
  assert.strictEqual(ix.replies[0].content, CLEAN_FIRST_POST);
  assert.strictEqual(ix.replies[0].files[0].name, "0w.png");
  assert.strictEqual(util.isGameOngoing({ channel }), true);
});

test("an accepted draw whose offer predates the leftover fields rematches with a clean first post", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await draw.execute(h.interaction(channel, ann()));
  injectLeftovers(channel);
  await draw.execute(h.interaction(channel, bob()));
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  const ix = h.interaction(channel, bob());
  await require("../commands/rematch").execute(ix);
  assert.strictEqual(ix.replies[0].content, CLEAN_FIRST_POST);
  assert.strictEqual(ix.replies[0].files[0].name, "0w.png");
});
