const test = require("node:test");
const assert = require("node:assert");
const util = require("../util");
const h = require("./helpers");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const rematch = require("../commands/rematch");
const resign = require("../commands/resign");

async function finishedGame(channel) {
  const first = h.seedGame(channel, { komi: 2, opening: "no-swap" });
  await resign.execute(h.interaction(channel, ann()));
  return first;
}

for (const [who, member] of [
  ["player 1", ann],
  ["player 2", bob],
]) {
  test(`${who} can ask for a rematch with the seats swapped`, async (t) => {
    h.useTempRoot(t);
    const channel = h.fakeChannel("900", "Ann-🆚-Bob");
    const first = await finishedGame(channel);
    assert.strictEqual(channel.name, "Ann-vs-Bob");
    const ix = h.interaction(channel, member());
    await rematch.execute(ix);
    const game = util.getGameData({ channel });
    assert.strictEqual(game.player1Id, "222");
    assert.strictEqual(game.player2Id, "111");
    assert.strictEqual(game.player1, "Bob");
    assert.strictEqual(game.player2, "Ann");
    assert.notStrictEqual(game.gameId, first.gameId);
    assert.strictEqual(game.size, first.size);
    assert.strictEqual(game.komi, 2);
    assert.strictEqual(game.opening, "no-swap");
    assert.strictEqual(channel.name, "Bob-🆚-Ann");
    assert.strictEqual(util.isGameOngoing({ channel }), true);
    assert.match(ix.replies[0].content, /^Your turn 1, <@222>\./);
  });
}

test("a rematch is refused while a game is in progress", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, ann());
  await rematch.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    { content: "There's still a game in progress!", ephemeral: true },
  ]);
  assert.strictEqual(util.getGameData({ channel }).player1Id, "111");
});

test("only the previous players can rematch", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  await finishedGame(channel);
  const ix = h.interaction(channel, h.fakeMember("333", "Cy"));
  await rematch.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    { content: "Only the previous players can rematch.", ephemeral: true },
  ]);
  assert.strictEqual(util.isGameOngoing({ channel }), false);
});
