const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const h = require("./helpers");
const resign = require("../commands/resign");
const { importHistory } = require("../mirror/import");

const HEADER =
  '[Player1 "ann"][Player2 "bob"][Size "6"][Komi "0"][Opening "swap"]';
const HISTORIC = "16430994061108f8e";
const UNFINISHED = "1643099406120aaaa";
const ILLEGAL = "1643099406130bbbb";

const writePtn = (gameId, body) =>
  fs.writeFileSync(paths.ptnFile(gameId), `${HEADER} ${body}`);

const gameFile = (channelId) =>
  path.join(paths.channelDir(channelId), "meta", "game.json");

// An ended game with no channel, one with no result, one that can't be
// replayed, one ended in a channel that still has it, and one ongoing
async function fiveGames(t) {
  h.useTempRoot(t);
  writePtn(HISTORIC, "a6 f1 d4 a6> Sc5 b6- 0-R");
  writePtn(UNFINISHED, "a6 f1");
  writePtn(ILLEGAL, "a6 A1 d4 B2> 0-R");

  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const ended = h.seedGame(channel, { flatCounts: false }).gameId;
  await h.play(channel, ["a1", "e5"]);
  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  fs.writeFileSync(
    path.join(paths.channelDir("900"), "meta", "discord.json"),
    JSON.stringify({ guildId: "g1", parentId: "500" }),
  );

  const other = h.fakeChannel("901", "Ann-🆚-Bob");
  const ongoing = h.seedGame(other).gameId;
  await h.play(other, ["a1"]);

  return { ended, ongoing };
}

function fakeStore() {
  const calls = [];
  return {
    calls,
    async importGame(gameId, documents) {
      calls.push([gameId, documents]);
    },
  };
}

// Never waits, and notes what it was asked to wait
function fakeSleep() {
  const waits = [];
  const sleep = async (ms) => waits.push(ms);
  return { waits, sleep };
}

function run(store, options) {
  return importHistory({
    store,
    log: () => {},
    sleep: fakeSleep().sleep,
    ...options,
  });
}

function assertSummary(summary, { ended, ongoing }) {
  assert.deepStrictEqual(summary, {
    imported: [HISTORIC, ended].sort(),
    ongoing: [ongoing],
    noResult: [UNFINISHED],
    failed: [
      { gameId: ILLEGAL, reason: `Can't replay ${ILLEGAL}: Invalid move` },
    ],
  });
}

test("the ended games are imported, and the rest are listed", async (t) => {
  const games = await fiveGames(t);
  const store = fakeStore();
  assertSummary(await run(store), games);

  const written = new Map(store.calls);
  assert.strictEqual(store.calls.length, 2);
  assert.strictEqual(written.get(HISTORIC).game.discord, null);
  assert.deepStrictEqual(written.get(HISTORIC).game.config.discordIds, [
    null,
    null,
  ]);

  const { game, root } = written.get(games.ended);
  const { player1Id, player2Id } = JSON.parse(
    fs.readFileSync(gameFile("900"), "utf8"),
  );
  assert.deepStrictEqual(game.config.discordIds, [player1Id, player2Id]);
  assert.strictEqual(game.config.flatCounts, false);
  assert.deepStrictEqual(game.discord, {
    guildId: "g1",
    parentId: "500",
    channelId: "900",
    exists: true,
  });
  assert.strictEqual(game.state.result, "0-1");
  assert.deepStrictEqual(
    root.plies.map(({ ply }) => ply),
    ["a1", "e5"],
  );
});

test("a channel with no discord.json gives no discord", async (t) => {
  const { ended } = await fiveGames(t);
  fs.rmSync(path.join(paths.channelDir("900"), "meta", "discord.json"));
  const store = fakeStore();
  await run(store);
  const { game } = new Map(store.calls).get(ended);
  assert.strictEqual(game.discord, null);
  assert.deepStrictEqual(game.config.discordIds, ["111", "222"]);
});

test("a dry run lists the same games and writes nothing", async (t) => {
  const games = await fiveGames(t);
  const store = fakeStore();
  const { waits, sleep } = fakeSleep();
  assertSummary(await run(store, { dryRun: true, sleep }), games);
  assert.deepStrictEqual(store.calls, []);
  assert.deepStrictEqual(waits, []);
});

test("running again writes the same documents", async (t) => {
  await fiveGames(t);
  const first = fakeStore();
  const second = fakeStore();
  await run(first);
  await run(second);
  assert.deepStrictEqual(second.calls, first.calls);
});

test("writes are at least a twentieth of a second apart", async (t) => {
  await fiveGames(t);
  writePtn("1643099406140cccc", "a6 f1 0-R");
  const events = [];
  await run(
    { importGame: async () => events.push("write") },
    { sleep: async (ms) => events.push(ms) },
  );
  assert.deepStrictEqual(events, ["write", 50, "write", 50, "write"]);
});

test("a write that fails is listed, and the run goes on", async (t) => {
  const { ended } = await fiveGames(t);
  const summary = await run({
    async importGame(gameId) {
      if (gameId === HISTORIC) throw new Error("unavailable");
    },
  });
  assert.deepStrictEqual(summary.imported, [ended]);
  assert.deepStrictEqual(summary.failed[0], {
    gameId: HISTORIC,
    reason: "unavailable",
  });
  assert.strictEqual(summary.failed.length, 2);
});
