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
