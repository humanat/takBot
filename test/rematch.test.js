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

test("a rematch of a game started from a custom TPS posts the same first board", async (t) => {
  h.useTempRoot(t);
  const { createRemoteMessage, runRemote } = require("../remote");
  const home = h.fakeChannel("500", "tak-challenges");
  await runRemote(
    (m) =>
      require("../commands/tak").startGame(m, bob(), {
        color: "white",
        tps: "x3/x3/x3 1 3",
      }),
    createRemoteMessage({ channel: home, member: ann() }),
  );
  const thread = home.createdThreads[0];
  const start = thread.sent[0];
  assert.strictEqual(start.files[0].name, "2b.png");
  await resign.execute(h.interaction(thread, ann()));
  const ix = h.interaction(thread, ann());
  await rematch.execute(ix);
  assert.strictEqual(ix.replies[0].files[0].name, start.files[0].name);
  assert.strictEqual(
    ix.replies[0].content,
    start.content
      .replace("Ann started a game from PTN Ninja. ", "")
      .replace("<@111>", "<@222>"),
  );
});

const FIRST_POST =
  "Your turn 1, <@222>.\nType a valid move in [PTN](<https://ustak.org/portable-tak-notation/>) to play.";

test("a remote rematch says who started it, and pings only the next player", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await resign.execute(h.interaction(channel, ann()));
  const { createRemoteMessage, runRemote } = require("../remote");
  await runRemote(
    (m) => rematch.execute(m),
    createRemoteMessage({ channel, member: ann() }),
  );
  const post = channel.sent.at(-1);
  assert.strictEqual(post.content, `Ann started a rematch. ${FIRST_POST}`);
  assert.deepStrictEqual(post.allowedMentions, { users: ["222"] });
});

test("a rematch through Discord is posted as before", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await resign.execute(h.interaction(channel, ann()));
  const ix = h.interaction(channel, ann());
  await rematch.execute(ix);
  assert.deepStrictEqual(Object.keys(ix.replies[0]), ["content", "files"]);
  assert.strictEqual(ix.replies[0].content, FIRST_POST);
});

test("a rematch goes ahead though the channel can't be renamed", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const first = await finishedGame(channel);
  const failure = h.discordError(50013);
  channel.setName = async () => {
    throw failure;
  };
  const { mock } = t.mock.method(console, "error", () => {});
  await rematch.execute(h.interaction(channel, ann()));
  await new Promise(setImmediate);
  assert.notStrictEqual(util.getGameData({ channel }).gameId, first.gameId);
  assert.deepStrictEqual(
    mock.calls.map((call) => call.arguments),
    [[failure]],
  );
});
