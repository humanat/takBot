const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");
const { createRemoteMessage, runRemote } = require("../remote");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const undo = require("../commands/undo");
const draw = require("../commands/draw");
const resign = require("../commands/resign");
const rematch = require("../commands/rematch");

function setup(t, overrides) {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel, overrides);
  return { channel, game };
}

const move = (channel, member, ply) =>
  runRemote(
    (m) => util.handleMove(m, ply),
    createRemoteMessage({ channel, member }),
  );

test("a remote move is applied and posted in the channel", async (t) => {
  const { channel } = setup(t);
  const out = await move(channel, ann(), "a1");
  assert.deepStrictEqual(out, { ok: true });
  assert.strictEqual(util.getGameData({ channel }).tps, "x5/x5/x5/x5/2,x4 2 1");
  assert.strictEqual(channel.sent.length, 1);
  // Exactly what a move typed in Discord posts
  const typed = setup(t).channel;
  await h.play(typed, ["a1"]);
  assert.strictEqual(channel.sent[0].content, typed.sent[0].content);
  assert.match(channel.sent[0].content, /^a1 \| .*<@222>/);
});

test("a remote rejection is returned, not posted", async (t) => {
  const { channel } = setup(t);
  const out = await move(channel, bob(), "a1");
  assert.deepStrictEqual(out, {
    ok: false,
    error: "You are not the active player.",
  });
  assert.strictEqual(channel.sent.length, 0);
});

test("a remote move in a finished game is refused with a reason", async (t) => {
  const { channel } = setup(t);
  await resign.execute(h.interaction(channel, ann()));
  const sent = channel.sent.length;
  const out = await move(channel, ann(), "a1");
  assert.deepStrictEqual(out, {
    ok: false,
    error: "There is no ongoing game in this channel.",
  });
  assert.strictEqual(channel.sent.length, sent);
});

test("a remote move by someone who isn't playing is refused with a reason", async (t) => {
  const { channel } = setup(t);
  const out = await move(channel, h.fakeMember("333", "Cy"), "a1");
  assert.deepStrictEqual(out, { ok: false, error: "This isn't your game." });
  assert.strictEqual(channel.sent.length, 0);
});

test("a game against oneself takes remote moves on both turns", async (t) => {
  const { channel } = setup(t, { player2Id: "111", player2: "Ann" });
  assert.deepStrictEqual(await move(channel, ann(), "a1"), { ok: true });
  assert.deepStrictEqual(await move(channel, ann(), "b1"), { ok: true });
  assert.strictEqual(channel.sent.length, 2);
});

test("a remote move's comments reach the PTN", async (t) => {
  const { channel, game } = setup(t);
  assert.deepStrictEqual(await move(channel, ann(), "a1 {nice}"), {
    ok: true,
  });
  assert.ok(
    fs.readFileSync(paths.ptnFile(game.gameId), "utf8").includes("a1 {nice}"),
  );
});

test("undo, draw and resign run from a remote message", async (t) => {
  const { channel } = setup(t);
  await h.play(channel, ["a1"]);

  const remote = (member) => createRemoteMessage({ channel, member });

  assert.deepStrictEqual(
    await runRemote((m) => undo.execute(m), remote(ann())),
    {
      ok: true,
    },
  );
  assert.strictEqual(util.getGameData({ channel }).hl, undefined);

  assert.deepStrictEqual(
    await runRemote((m) => draw.execute(m), remote(ann())),
    {
      ok: true,
    },
  );
  assert.strictEqual(util.getGameData({ channel }).drawOffer.playerId, "111");

  assert.deepStrictEqual(
    await runRemote((m) => resign.execute(m), remote(ann())),
    { ok: true },
  );
  assert.strictEqual(util.isGameOngoing({ channel }), false);
});

test("an action that throws is a rejection, not a crash", async (t) => {
  const { channel } = setup(t);
  t.mock.method(console, "error", () => {});
  const msg = createRemoteMessage({ channel, member: ann() });
  assert.deepStrictEqual(
    await runRemote(async () => {
      throw new Error("x");
    }, msg),
    { ok: false, error: "Something went wrong." },
  );
});

test("a remote rematch reports the new game", async (t) => {
  const { channel, game } = setup(t);
  await resign.execute(h.interaction(channel, ann()));
  const out = await runRemote(
    (m) => rematch.execute(m),
    createRemoteMessage({ channel, member: ann() }),
  );
  const saved = util.getGameData({ channel });
  assert.deepStrictEqual(out, {
    ok: true,
    gameId: saved.gameId,
    channelId: "900",
  });
  assert.notStrictEqual(out.gameId, game.gameId);
});

test("a remote move pings only the next player, a Discord move uses no allowedMentions", async (t) => {
  const { channel } = setup(t);
  await move(channel, ann(), "a1");
  assert.deepStrictEqual(channel.sent[0].allowedMentions, { users: ["222"] });
  await h.play(channel, ["b1"]);
  assert.strictEqual(channel.sent[1].allowedMentions, undefined);
});

test("a remote move that ends the game is posted as a typed one, and pings nobody", async (t) => {
  const { channel } = setup(t, { size: 3 });
  await h.play(channel, ["a3", "a1", "b1", "b3"]);
  assert.deepStrictEqual(await move(channel, ann(), "c1"), { ok: true });
  const end = channel.sent.find((m) => /Game Ended R-0/.test(m.content));
  assert.ok(end, "the game-end message was sent");
  assert.ok(end.content.startsWith("c1 | GG "), end.content);
  assert.deepStrictEqual(end.allowedMentions, { users: [] });
  for (const post of channel.sent.slice(-2)) {
    assert.deepStrictEqual(post.allowedMentions, { users: [] });
  }
});

test("a remote move in a channel with no game data is refused with a reason", async (t) => {
  const { channel } = setup(t);
  fs.rmSync(
    require("path").join(paths.channelDir(channel.id), "meta", "game.json"),
  );
  assert.deepStrictEqual(await move(channel, ann(), "a1"), {
    ok: false,
    error: "There is no ongoing game in this channel.",
  });
  assert.strictEqual(channel.sent.length, 0);
});

test("a resignation typed in Discord still waits for the rename", async (t) => {
  const { channel } = setup(t);
  let release;
  channel.setName = () => new Promise((resolve) => (release = resolve));
  let isDone = false;
  const done = resign
    .execute(h.interaction(channel, ann()))
    .then(() => (isDone = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(isDone, false);
  release();
  await done;
});

test("a remote post names who acted without mentioning them", async (t) => {
  const { channel } = setup(t);
  await h.play(channel, ["a1"]);
  await runRemote(
    (m) => require("../commands/resign").execute(m),
    createRemoteMessage({ channel, member: h.fakeMember("222", "_B*ob_") }),
  );
  const post = channel.sent.find((m) => / resigned\. /.test(m.content));
  assert.ok(post, "the resignation was posted");
  assert.ok(!post.content.includes("<@222>"), post.content);
  assert.ok(
    post.content.startsWith("**\\_B\\*ob\\_** resigned. "),
    post.content,
  );
});
