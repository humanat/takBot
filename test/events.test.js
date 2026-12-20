const test = require("node:test");
const assert = require("node:assert");
const util = require("../util");
const { gameEvents, emitGameChanged } = require("../events");
const h = require("./helpers");
const { createRemoteMessage, runRemote } = require("../remote");
const tak = require("../commands/tak");
const undo = require("../commands/undo");
const draw = require("../commands/draw");
const resign = require("../commands/resign");
const rematch = require("../commands/rematch");
const end = require("../commands/end");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");

// Subscribe to "changed", and unsubscribe when the test ends.
function collect(t) {
  const seen = [];
  const listener = (event) => seen.push(event);
  gameEvents.on("changed", listener);
  t.after(() => gameEvents.off("changed", listener));
  return seen;
}

const kinds = (seen) => seen.map((e) => e.kind);

test("each action announces itself once", async (t) => {
  h.useTempRoot(t);
  // A draw offer logs a known TypeError (see draw.test.js).
  t.mock.method(console, "error", () => {});
  const seen = collect(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const out = await runRemote(
    (m) => tak.startGame(m, bob(), { color: "white", size: 5 }),
    createRemoteMessage({ channel: home, member: ann() }),
  );
  const thread = home.createdThreads[0];
  const gameId = out.gameId;
  await h.play(thread, ["a1"]);
  await undo.execute(h.interaction(thread, ann()));
  await h.play(thread, ["a1"]);
  await draw.execute(h.interaction(thread, ann()));
  await draw.execute(h.interaction(thread, bob()));
  assert.deepStrictEqual(kinds(seen), [
    "start",
    "move",
    "undo",
    "move",
    "drawOffer",
    "end",
  ]);
  assert.ok(
    seen.every((e) => e.channelId === thread.id && e.gameId === gameId),
  );
});

test("the state is on disk when each event is announced", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const states = [];
  const listener = (e) =>
    states.push([
      e.kind,
      util.getGameData({ channel }).tps,
      util.isGameOngoing({ channel }),
    ]);
  gameEvents.on("changed", listener);
  t.after(() => gameEvents.off("changed", listener));
  await h.play(channel, ["a1"]);
  const afterMove = util.getGameData({ channel }).tps;
  await resign.execute(h.interaction(channel, ann()));
  assert.deepStrictEqual(states, [
    ["move", afterMove, true],
    ["end", undefined, false],
  ]);
});

test("the move that makes a road announces end, not move", async (t) => {
  h.useTempRoot(t);
  const seen = collect(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel, { size: 3 });
  await h.play(channel, ["a3", "a1", "b1", "b3", "c1"]);
  assert.deepStrictEqual(kinds(seen), ["move", "move", "move", "move", "end"]);
});

test("resign, rematch and /end announce themselves", async (t) => {
  h.useTempRoot(t);
  const seen = collect(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const first = h.seedGame(channel);
  await resign.execute(h.interaction(channel, ann()));
  await rematch.execute(h.interaction(channel, ann()));
  const second = util.getGameData({ channel }).gameId;
  await end.execute(h.interaction(channel, ann()));
  assert.deepStrictEqual(
    seen.map((e) => [e.kind, e.gameId]),
    [
      ["end", first.gameId],
      ["rematch", second],
      ["cancel", second],
    ],
  );
  assert.ok(seen.every((e) => e.channelId === "900"));
  assert.notStrictEqual(first.gameId, second);
});

test("deleting a game channel announces channelDeleted once", async (t) => {
  h.useTempRoot(t);
  const seen = collect(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel);
  util.removeChannelFolder(channel);
  assert.deepStrictEqual(seen, [
    { channelId: "900", kind: "channelDeleted", gameId: game.gameId },
  ]);
  assert.strictEqual(util.getGameData({ channel }), undefined);
  // A channel with no game announces nothing.
  util.removeChannelFolder(h.fakeChannel("901"));
  assert.strictEqual(seen.length, 1);
});

test("a refused action announces nothing", async (t) => {
  h.useTempRoot(t);
  const seen = collect(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await util.handleMove(h.discordMessage(channel, bob(), "a1"), "a1");
  await util.handleMove(h.discordMessage(channel, ann(), "z9"), "z9");
  await undo.execute(h.interaction(channel, ann()));
  await resign.execute(h.interaction(channel, h.fakeMember("333", "Cy")));
  await rematch.execute(h.interaction(channel, ann()));
  assert.deepStrictEqual(seen, []);
});

test("a listener that throws doesn't break the move", async (t) => {
  h.useTempRoot(t);
  const logged = t.mock.method(console, "error", () => {});
  const boom = () => {
    throw new Error("listener failed");
  };
  gameEvents.on("changed", boom);
  t.after(() => gameEvents.off("changed", boom));
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await h.play(channel, ["a1"]);
  assert.strictEqual(util.getGameData({ channel }).hl, "a1");
  assert.strictEqual(channel.sent.length, 1);
  assert.strictEqual(logged.mock.callCount(), 1);
  assert.strictEqual(
    logged.mock.calls[0].arguments[0].message,
    "listener failed",
  );
  assert.doesNotThrow(() => emitGameChanged("900", "move", "x"));
});

test("an async listener that rejects doesn't break the move and is logged", async (t) => {
  h.useTempRoot(t);
  const logged = t.mock.method(console, "error", () => {});
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const boom = async () => {
    throw new Error("async listener failed");
  };
  gameEvents.on("changed", boom);
  t.after(() => gameEvents.off("changed", boom));
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  await h.play(channel, ["a1"]);
  // let the rejection settle
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(util.getGameData({ channel }).hl, "a1");
  assert.strictEqual(channel.sent.length, 1);
  assert.deepStrictEqual(unhandled, []);
  assert.strictEqual(logged.mock.callCount(), 1);
  assert.strictEqual(
    logged.mock.calls[0].arguments[0].message,
    "async listener failed",
  );
});
