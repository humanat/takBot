const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const resign = require("../commands/resign");

test("player 1 resigning records 0-1", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, ann());
  await resign.execute(ix);
  assert.match(ix.replies[0].content, /^GG <@\d+>! Game Ended 0-1\n/);
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  assert.ok(fs.readFileSync(paths.resultsFile(), "utf8").includes(", 0-1"));
  assert.strictEqual(channel.name, "Ann-vs-Bob");
});

test("player 2 resigning records 1-0", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, bob());
  await resign.execute(ix);
  assert.match(ix.replies[0].content, /^GG <@\d+>! Game Ended 1-0\n/);
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  assert.ok(fs.readFileSync(paths.resultsFile(), "utf8").includes(", 1-0"));
});

test("a non-player can't resign the game", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, h.fakeMember("333", "Cy"));
  await resign.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    { content: "You are not an active player.", ephemeral: true },
  ]);
  assert.strictEqual(util.isGameOngoing({ channel }), true);
  assert.strictEqual(fs.existsSync(paths.resultsFile()), false);
});
