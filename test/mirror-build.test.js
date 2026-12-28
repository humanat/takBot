const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { setTimeout: wait } = require("timers/promises");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");
const { createRemoteMessage, runRemote } = require("../remote");
const { startGame } = require("../commands/tak");
const undo = require("../commands/undo");
const draw = require("../commands/draw");
const resign = require("../commands/resign");
const rematch = require("../commands/rematch");
const { buildGame, replay, resultFromHistory } = require("../mirror/build");

const ann = () => h.fakeMember("1", "Ann");
const bob = () => h.fakeMember("2", "Bob");

const DISCORD = {
  guildId: "g",
  channelId: "c",
  parentId: "500",
  exists: true,
};

async function remote(channel, member, action) {
  const msg = createRemoteMessage({ channel, member });
  const out = await runRemote(action, msg);
  assert.strictEqual(out.ok, true, out.error);
  return out;
}

// Ann challenges Bob, taking the first seat
async function start(t, params = {}) {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const { gameId } = await remote(home, ann(), (m) =>
    startGame(m, bob(), { color: "white", size: 5, ...params }),
  );
  const channel = home.createdThreads[0];
  const build = () =>
    buildGame({ gameId, channelId: channel.id, discord: DISCORD });
  return { channel, gameId, build };
}

const move = (channel, member, ply) =>
  remote(channel, member, (m) => util.handleMove(m, ply));
const act = (channel, member, command) =>
  remote(channel, member, (m) => command.execute(m));

test("a new game", async (t) => {
  const { gameId, build } = await start(t, { komi: 2 });
  const { game, root } = build();
  assert.strictEqual(game.source, "takbot");
  assert.strictEqual(game.name, "");
  assert.deepStrictEqual(game.config, {
    isPrivate: false,
    isOpen: false,
    players: [null, null],
    discordIds: ["1", "2"],
    playerNames: ["Ann", "Bob"],
    flatCounts: true,
    stackCounts: true,
    showRoads: true,
    scratchboard: true,
  });
  assert.deepStrictEqual(game.tags, {
    player1: "Ann",
    player2: "Bob",
    size: 5,
    komi: 2,
  });
  assert.deepStrictEqual(game.state, {
    tps: "x5/x5/x5/x5/x5 1 1",
    plyIndex: 0,
    hasEnded: false,
    result: "",
    drawOffer: null,
  });
  assert.deepStrictEqual(game.discord, DISCORD);
  assert.strictEqual(game.createdBy, null);
  assert.strictEqual(game.updatedBy, null);
  assert.strictEqual(game.createdAt.getTime(), Number(gameId.slice(0, 13)));
  assert.deepStrictEqual(root, {
    parent: null,
    name: "root",
    uid: null,
    plies: [],
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
  });
});

test("board preferences and the opening are copied", async (t) => {
  const { build } = await start(t, {
    opening: "no-swap",
    flatCounts: false,
    stackCounts: false,
    showRoads: false,
  });
  const { game } = build();
  assert.strictEqual(game.tags.opening, "no-swap");
  assert.strictEqual(game.config.flatCounts, false);
  assert.strictEqual(game.config.stackCounts, false);
  assert.strictEqual(game.config.showRoads, false);
});

test("a board preference turned off leaves the others on", async (t) => {
  const { build } = await start(t, { flatCounts: false });
  const { flatCounts, stackCounts, showRoads } = build().game.config;
  assert.deepStrictEqual(
    [flatCounts, stackCounts, showRoads],
    [false, true, true],
  );
});

test("moves", async (t) => {
  const { channel, build } = await start(t);
  await move(channel, ann(), "a1");
  await move(channel, bob(), "e5");
  const { game, root } = build();
  assert.deepStrictEqual(root.plies, [
    { index: 0, ply: "a1" },
    { index: 1, ply: "e5" },
  ]);
  assert.strictEqual(game.state.plyIndex, 2);
  assert.strictEqual(
    game.state.tps,
    util.getGameData({ channelId: channel.id }).tps,
  );
});

test("a move's comments go with it", async (t) => {
  const { channel, build } = await start(t);
  await move(channel, ann(), "a1");
  await move(channel, bob(), "e5");
  await move(channel, ann(), "c3 {nice} {again}");
  assert.deepStrictEqual(build().root.plies[2], {
    index: 2,
    ply: "c3",
    comments: ["nice", "again"],
  });
});

test("an undo moves time forward", async (t) => {
  const { channel, build } = await start(t);
  await move(channel, ann(), "a1");
  const before = build();
  assert.deepStrictEqual(build(), before);
  await wait(20);
  await act(channel, ann(), undo);
  const after = build();
  assert.strictEqual(after.root.plies.length, before.root.plies.length - 1);
  assert.ok(after.game.updatedAt >= before.game.updatedAt);
  assert.deepStrictEqual(after.game.updatedAt, after.root.updatedAt);
});

test("a draw offer lasts until the next move", async (t) => {
  const { channel, build } = await start(t);
  await act(channel, bob(), draw);
  assert.strictEqual(build().game.state.drawOffer, 2);
  await move(channel, ann(), "a1");
  assert.strictEqual(build().game.state.drawOffer, null);
  await act(channel, ann(), draw);
  assert.strictEqual(build().game.state.drawOffer, 1);
});

test("a draw offer made at another position is ignored", async (t) => {
  const { channel, build } = await start(t);
  const file = path.join(paths.channelDir(channel.id), "meta", "game.json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  stored.drawOffer = { playerId: "2", tps: "x5/x5/x5/x5/x5 2 1" };
  fs.writeFileSync(file, JSON.stringify(stored));
  assert.strictEqual(build().game.state.drawOffer, null);
});

test("a game ended by resignation", async (t) => {
  const { channel, build } = await start(t);
  await move(channel, ann(), "a1");
  await move(channel, bob(), "e5");
  const { tps } = util.getGameData({ channelId: channel.id });
  await act(channel, bob(), draw);
  await act(channel, ann(), resign);
  const announced = channel.sent
    .map((m) => m.content.match(/Game Ended (\S+)/))
    .find(Boolean)[1];
  const { game } = build();
  assert.strictEqual(game.state.hasEnded, true);
  assert.strictEqual(game.state.result, announced);
  assert.strictEqual(game.tags.result, announced);
  assert.strictEqual(game.state.tps, tps);
  assert.strictEqual(game.state.drawOffer, null);
  assert.deepStrictEqual(game.config.discordIds, ["1", "2"]);
});

test("a game ended on the board", async (t) => {
  const { channel, build } = await start(t, { size: 3 });
  for (const [member, ply] of [
    [ann, "a3"],
    [bob, "a1"],
    [ann, "b1"],
    [bob, "b3"],
    [ann, "c1"],
  ]) {
    await move(channel, member(), ply);
  }
  const { game } = build();
  assert.strictEqual(game.state.hasEnded, true);
  assert.strictEqual(game.state.result, "R-0");
  assert.strictEqual(game.state.plyIndex, 5);
});

test("a game started from a position", async (t) => {
  const tps = "x5/x5/x2,1,x2/x5/2,x4 1 2";
  const { channel, build } = await start(t, { tps, caps: 0 });
  const { game } = build();
  assert.strictEqual(game.tags.tps, tps);
  assert.strictEqual(game.tags.caps, 0);
  assert.strictEqual(game.state.tps, tps);
  await move(channel, ann(), "b2");
  const ongoing = build().game.state.tps;
  await act(channel, ann(), resign);
  assert.strictEqual(build().game.state.tps, ongoing);
});

test("an ongoing game with the scratch board off is built, without its scratch board", async (t) => {
  const { channel, build } = await start(t, { scratchboard: false });
  await move(channel, ann(), "a1");
  const { game } = build();
  assert.strictEqual(game.state.hasEnded, false);
  assert.strictEqual(game.config.scratchboard, false);
  await act(channel, ann(), resign);
  // Left as it was: PTN Ninja unlocks a game by its having ended
  assert.strictEqual(build().game.config.scratchboard, false);
});

for (const [what, params] of [
  ["blind game", { blind: true }],
  [
    "blind game with the scratch board off",
    { blind: true, scratchboard: false },
  ],
]) {
  test(`an ongoing ${what} is not built until it ends`, async (t) => {
    const { channel, build } = await start(t, params);
    await move(channel, ann(), "a1");
    assert.strictEqual(build(), null);
    await act(channel, ann(), resign);
    assert.strictEqual(build().game.state.hasEnded, true);
  });
}

test("a game with no PTN is not built", (t) => {
  h.useTempRoot(t);
  assert.strictEqual(
    buildGame({ gameId: "nope", channelId: null, discord: null }),
    null,
  );
});

const IMPORT_ID = "16430994061108f8e";
const HEADER =
  '[Date "2022.01.25"][Time "08:30:06"][Site "https://github.com/humanat/takBot"][Player1 "ann"][Player2 "bob"][Size "6"][Komi "0"][Opening "swap"][Date "2022.01.25"][Time "12:33:16"][Result "0-R"]';

function importFile(t, text) {
  h.useTempRoot(t);
  fs.writeFileSync(paths.ptnFile(IMPORT_ID), text);
  return () => buildGame({ gameId: IMPORT_ID, channelId: null, discord: null });
}

test("an imported file with no channel", (t) => {
  const build = importFile(t, `${HEADER} a6 f1 d4 a6> Sc5 b6- 0-R`);
  const { game, root } = build();
  assert.deepStrictEqual(game.config, {
    isPrivate: false,
    isOpen: false,
    players: [null, null],
    discordIds: [null, null],
    playerNames: ["ann", "bob"],
  });
  assert.strictEqual(game.discord, null);
  assert.deepStrictEqual(game.tags, {
    player1: "ann",
    player2: "bob",
    size: 6,
    result: "0-R",
  });
  assert.strictEqual(game.state.result, "0-R");
  assert.strictEqual(game.state.plyIndex, root.plies.length);
  assert.strictEqual(game.createdAt.getTime(), 1643099406110);
});

test("a file that can't be replayed throws", (t) => {
  const build = importFile(t, `${HEADER} a6 A1 d4 B2> 0-R`);
  assert.throws(build, {
    message: `Can't replay ${IMPORT_ID}: Invalid move`,
  });
});

test("a result can come from the history file", (t) => {
  const build = importFile(t, '[Player1 "ann"][Player2 "bob"][Size "6"] a6 f1');
  assert.strictEqual(resultFromHistory(IMPORT_ID), "");
  assert.strictEqual(build(), null);
  fs.writeFileSync(
    paths.resultsFile(),
    `game_id, player1, player2, komi, opening, result\n${IMPORT_ID}, ann, bob, 0, swap, 1-0\n`,
  );
  assert.strictEqual(resultFromHistory(IMPORT_ID), "1-0");
  const { game } = build();
  assert.strictEqual(game.state.result, "1-0");
  assert.strictEqual(game.tags.result, "1-0");
});

test("a rematch leaves the old game without its channel's metadata", async (t) => {
  const { channel, gameId, build } = await start(t);
  await move(channel, ann(), "a1");
  await act(channel, ann(), resign);
  const ended = build();
  await wait(20);
  await act(channel, ann(), rematch);
  const { game, root } = build();
  assert.strictEqual(game.state.hasEnded, true);
  // Nor the board preferences, which the store keeps
  assert.deepStrictEqual(game.config, {
    isPrivate: false,
    isOpen: false,
    players: [null, null],
    discordIds: [null, null],
    playerNames: ["Ann", "Bob"],
  });
  assert.deepStrictEqual(root.plies, ended.root.plies);
  assert.deepStrictEqual(
    game.updatedAt,
    fs.statSync(paths.ptnFile(gameId)).mtime,
  );
});

test("replay plays a no-edge swap as a swap", () => {
  const { tps, result } = replay({ size: "5", opening: "no-edge swap" }, [
    { ply: "b2" },
  ]);
  assert.strictEqual(tps, "x5/x5/x5/x,2,x3/x5 2 1");
  assert.strictEqual(result, "");
});
