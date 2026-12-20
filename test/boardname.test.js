const test = require("node:test");
const assert = require("node:assert");
const util = require("../util");
const h = require("./helpers");
const { createRemoteMessage, runRemote } = require("../remote");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const redraw = require("../commands/redraw");
const undo = require("../commands/undo");
const rematch = require("../commands/rematch");
const resign = require("../commands/resign");
const { startGame } = require("../commands/tak");

const plies = ["a1", "e5", "b3", "d3", "c5", "e1"];
const name = (ix) => ix.replies[0].files[0].name;

async function startFrom(home, tps) {
  await runRemote(
    (m) => startGame(m, bob(), { color: "white", ...(tps && { tps }) }),
    createRemoteMessage({ channel: home, member: ann() }),
  );
  return home.createdThreads[0];
}

test("a move's board is named for the ply just played", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await h.play(channel, plies);
  assert.deepStrictEqual(
    channel.sent.map((m) => m.files[0].name),
    ["1w.png", "1b.png", "2w.png", "2b.png", "3w.png", "3b.png"],
  );
});

test("/redraw is named like the move that produced the position", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  for (let i = 0; i < plies.length; i++) {
    await h.play(channel, [plies[i]]);
    const ix = h.interaction(channel, ann());
    await redraw.execute(ix);
    assert.strictEqual(name(ix), channel.sent[i].files[0].name);
  }
});

test("a fresh game's /redraw is 0w.png", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, ann());
  await redraw.execute(ix);
  assert.strictEqual(name(ix), "0w.png");
});

test("/undo is named for the ply now last", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await h.play(channel, plies);
  // Black's 3rd was last; its undo leaves white's 3rd, then black's 2nd...
  const expected = ["3w.png", "2b.png", "2w.png", "1b.png", "1w.png", "0w.png"];
  for (let i = 0; i < plies.length; i++) {
    const game = util.getGameData({ channel });
    const mover = game.turnMarker === "1" ? "222" : "111";
    const ix = h.interaction(channel, h.fakeMember(mover, "x"));
    await undo.execute(ix);
    assert.strictEqual(name(ix), expected[i]);
  }
});

for (const [tps, expected] of [
  ["x3/x3/x3 1 3", "2b.png"],
  ["x3/x3/x3 2 3", "3w.png"],
  [undefined, "0w.png"],
]) {
  test(`a start from ${tps || "no TPS"} and its rematch post ${expected}`, async (t) => {
    h.useTempRoot(t);
    const home = h.fakeChannel("500", "tak-challenges");
    const thread = await startFrom(home, tps);
    assert.strictEqual(thread.sent[0].files[0].name, expected);
    await resign.execute(h.interaction(thread, ann()));
    const ix = h.interaction(thread, ann());
    await rematch.execute(ix);
    assert.strictEqual(name(ix), expected);
    // and a redraw of that position agrees
    const rd = h.interaction(thread, bob());
    await redraw.execute(rd);
    assert.strictEqual(name(rd), expected);
  });
}

test("the turn and move number are still not stored with the game", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const thread = await startFrom(home, "x3/x3/x3 2 3");
  const fs = require("fs");
  const paths = require("../paths");
  const stored = JSON.parse(
    fs.readFileSync(
      require("path").join(paths.channelDir(thread.id), "meta", "game.json"),
      "utf8",
    ),
  );
  assert.strictEqual("turnMarker" in stored, false);
  assert.strictEqual("moveNumber" in stored, false);
});
