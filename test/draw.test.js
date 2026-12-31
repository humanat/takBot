const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const draw = require("../commands/draw");
const { createRemoteMessage, runRemote } = require("../remote");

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

test("asking again withdraws the offer, and it can be offered anew", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await draw.execute(h.interaction(channel, ann()));
  const ix = h.interaction(channel, ann());
  await draw.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    { content: "<@111> withdrew their draw offer.", ephemeral: false },
  ]);
  assert.ok(!("drawOffer" in util.getGameData({ channel })));
  assert.ok(!("drawOffer" in storedGame(channel)));
  assert.strictEqual(util.isGameOngoing({ channel }), true);

  // The opponent's /draw is now an offer of their own, not an acceptance
  await draw.execute(h.interaction(channel, bob()));
  assert.strictEqual(util.getGameData({ channel }).drawOffer.playerId, "222");
  assert.strictEqual(util.isGameOngoing({ channel }), true);
});

test("a withdrawal tells the mirror", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await draw.execute(h.interaction(channel, ann()));
  const seen = [];
  const listener = (...args) => seen.push(args);
  const { gameEvents } = require("../events");
  gameEvents.on("changed", listener);
  t.after(() => gameEvents.off("changed", listener));
  await draw.execute(h.interaction(channel, ann()));
  assert.strictEqual(seen.length, 1);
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

const remoteDraw = (channel, member) =>
  runRemote((m) => draw.execute(m), createRemoteMessage({ channel, member }));

test("a remote draw offer pings only the opponent", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await remoteDraw(channel, ann());
  assert.deepStrictEqual(channel.sent.at(-1), {
    content: "**Ann** offers a draw. <@222>, use `/draw` to accept.",
    files: [],
    pinned: false,
    allowedMentions: { users: ["222"] },
  });
});

test("a remote acceptance says who accepted, and pings nobody", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel);
  await draw.execute(h.interaction(channel, ann()));
  await remoteDraw(channel, bob());
  const [post, notice] = channel.sent;
  assert.strictEqual(
    post.content,
    `**Bob** accepted the draw. Draw accepted! Game Ended 1/2-1/2\nHere's a link to the completed game:\nID: [${game.gameId}](${util.getLink(game.gameId)})`,
  );
  assert.deepStrictEqual(post.allowedMentions, { users: [] });
  assert.deepStrictEqual(notice.allowedMentions, { users: [] });
  assert.strictEqual(channel.sent.length, 2);
});

test("an offer and acceptance through Discord are posted as before", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel);
  const offer = h.interaction(channel, ann());
  await draw.execute(offer);
  assert.deepStrictEqual(offer.replies, [
    {
      content: "<@111> offers a draw. <@222>, use `/draw` to accept.",
      ephemeral: false,
    },
  ]);
  const accept = h.interaction(channel, bob());
  await draw.execute(accept);
  assert.deepStrictEqual(accept.replies, [
    {
      content: `Draw accepted! Game Ended 1/2-1/2\nHere's a link to the completed game:\nID: [${game.gameId}](${util.getLink(game.gameId)})`,
      ephemeral: false,
    },
  ]);
  assert.strictEqual(channel.sent[0].allowedMentions, undefined);
});

test("a remote withdrawal says who withdrew, and pings nobody", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await remoteDraw(channel, ann());
  const result = await remoteDraw(channel, ann());
  assert.deepStrictEqual(result, { ok: true });
  assert.deepStrictEqual(channel.sent.at(-1), {
    content: "**Ann** withdrew their draw offer.",
    files: [],
    pinned: false,
    allowedMentions: { users: [] },
  });
  assert.ok(!("drawOffer" in util.getGameData({ channel })));
});
