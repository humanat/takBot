const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");
const { createRemoteMessage, runRemote } = require("../remote");
const { startGame } = require("../commands/tak");
const rematch = require("../commands/rematch");
const resign = require("../commands/resign");
const linkCommand = require("../commands/link");
const mirrorModule = require("../mirror/index");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const URL = "https://x.test/g/G";
const WATCH = `\n[Play or watch on PTN Ninja](<${URL}>)`;
const config = { appUrl: "https://x.test", guilds: { g1: {} } };
// A remote start's first post says who started it
const STARTED = "Ann started a game from PTN Ninja. ";
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function useLink(t, fn = () => URL) {
  h.useTempRoot(t);
  util.setLiveLink(fn);
  t.after(() => util.setLiveLink(null));
}

// A running mirror with a fake store and Discord client, stopped before the
// temporary root goes away (hooks run in the order they're added)
function useMirror(t, { guildId = "g1", ...overrides } = {}) {
  let mirror;
  t.after(async () => {
    mirror.stop();
    await mirror.idle();
  });
  h.useTempRoot(t);
  const store = { ongoingGames: async () => [] };
  for (const method of [
    "writeGame",
    "writeGameKeepingPlayers",
    "markChannelGone",
    "deleteGame",
  ]) {
    store[method] = async () => {};
  }
  store.writeProfile = async () => {};
  store.setNextGame = async () => {};
  const client = {
    channels: { fetch: async () => ({ guildId, parentId: "p1" }) },
    users: h.fakeUsers(),
  };
  mirror = mirrorModule.start(client, {
    config: { ...config, chat: false, seeks: false, ...overrides },
    store,
    log: () => {},
    onError: (err) => assert.fail(err),
  });
  return mirror;
}

async function start(params = {}) {
  const home = h.fakeChannel("500", "tak-challenges");
  const out = await runRemote(
    (msg) => startGame(msg, bob(), { color: "white", ...params }),
    createRemoteMessage({ channel: home, member: ann() }),
  );
  assert.strictEqual(out.ok, true);
  const thread = home.createdThreads[0];
  return { thread, gameId: out.gameId, post: thread.sent[0].content };
}

async function link(channel, values = {}) {
  const ix = h.interaction(channel, ann());
  ix.options = h.options(values);
  await linkCommand.execute(ix);
  return ix.replies[0].content;
}

const turnMessage = (channel) => {
  const game = util.getGameData({ channel });
  return util.getTurnMessage(game, util.drawBoard(game));
};

async function playRematch(channel) {
  await resign.execute(h.interaction(channel, ann()));
  const ix = h.interaction(channel, ann());
  await rematch.execute(ix);
  return ix.replies[0].content;
}

test("liveLink is empty without a function, or when it returns nothing", (t) => {
  t.after(() => util.setLiveLink(null));
  assert.strictEqual(util.liveLink("900", "G"), "");
  util.setLiveLink(() => undefined);
  assert.strictEqual(util.liveLink("900", "G"), "");
  util.setLiveLink((channelId, gameId) => `${channelId}/${gameId}`);
  assert.strictEqual(util.liveLink("900", "G"), "900/G");
});

test("a failing link function costs only the link", (t) => {
  t.after(() => util.setLiveLink(null));
  t.mock.method(console, "error", () => {});
  util.setLiveLink(() => {
    throw new Error("broken");
  });
  assert.strictEqual(util.liveLink("900", "G"), "");
});

test("the start post, the rematch post and /link carry the live link", async (t) => {
  useLink(t);
  const { thread, gameId, post } = await start();
  assert.strictEqual(post, STARTED + turnMessage(thread) + WATCH);
  // The mirrored game's link alone, in place of the permalink
  assert.strictEqual(await link(thread), `<${URL}>`);
  const again = await playRematch(thread);
  assert.strictEqual(again, turnMessage(thread) + WATCH);
});

test("with no live link, the posts and /link are as they were", async (t) => {
  useLink(t, null);
  const { thread, gameId, post } = await start();
  assert.strictEqual(post, STARTED + turnMessage(thread));
  assert.strictEqual(await link(thread), util.getLink(gameId));
  const again = await playRematch(thread);
  assert.strictEqual(again, turnMessage(thread));
});

test("/link for a game given by ID has no live link", async (t) => {
  useLink(t);
  const { thread, gameId } = await start();
  assert.strictEqual(
    await link(thread, { game: gameId }),
    `Game ID: ${gameId}\n${util.getLink(gameId)}`,
  );
});

test("a mirrored game's new thread and /link point at the app", async (t) => {
  useMirror(t);
  const { thread, gameId, post } = await start();
  const url = `https://x.test/g/${gameId}`;
  assert.ok(post.endsWith(`\n[Play or watch on PTN Ninja](<${url}>)`), post);
  assert.strictEqual(await link(thread), `<${url}>`);
});

for (const [what, options, params] of [
  ["an ongoing blind game", {}, { blind: true }],
  ["a game in an unlisted guild", { guildId: "g2" }, {}],
  ["a mirror with no appUrl", { appUrl: null }, {}],
]) {
  test(`${what} gets no live link`, async (t) => {
    useMirror(t, options);
    const { thread, post } = await start(params);
    assert.doesNotMatch(post, /Play or watch/);
    assert.doesNotMatch(await link(thread), /x\.test/);
  });
}

const REFUSAL =
  "This game's scratch board is off, so its link isn't given until it ends.";

test("an ongoing game with the scratch board off gets the live link", async (t) => {
  useMirror(t);
  const { thread, gameId, post } = await start({ scratchboard: false });
  const url = `https://x.test/g/${gameId}`;
  assert.ok(post.endsWith(`\n[Play or watch on PTN Ninja](<${url}>)`), post);
  assert.strictEqual(await link(thread), `<${url}>`);
  const again = await playRematch(thread);
  const next = util.getGameData({ channel: thread }).gameId;
  assert.ok(
    again.endsWith(
      `\n[Play or watch on PTN Ninja](<https://x.test/g/${next}>)`,
    ),
    again,
  );
});

test("with no live link, /link still refuses a game with the scratch board off", async (t) => {
  useLink(t, null);
  const { thread } = await start({ scratchboard: false });
  assert.strictEqual(await link(thread), REFUSAL);
});

test("/link by ID refuses an ongoing game with the scratch board off, from any channel", async (t) => {
  useLink(t, null);
  const { thread, gameId } = await start({ scratchboard: false });
  const elsewhere = h.fakeChannel("900", "general");
  assert.strictEqual(await link(thread, { game: gameId }), REFUSAL);
  assert.strictEqual(await link(elsewhere, { game: gameId }), REFUSAL);
  // Once it has ended, its link is given like any other game's
  await resign.execute(h.interaction(thread, ann()));
  assert.match(
    await link(elsewhere, { game: gameId }),
    /^Game ID: \S+\n<https:\/\/ptn\.ninja\//,
  );
});

test("/link by ID gives an ongoing game's link when links are allowed", async (t) => {
  useLink(t, null);
  const { thread, gameId } = await start();
  assert.match(
    await link(thread, { game: gameId }),
    /^Game ID: \S+\n<https:\/\/ptn\.ninja\//,
  );
});

test("stopping the mirror takes the live link with it", async (t) => {
  const mirror = useMirror(t);
  const { thread } = await start();
  mirror.stop();
  assert.match(await link(thread), /^<https:\/\/ptn\.ninja\//);
  assert.doesNotMatch(await playRematch(thread), /PTN Ninja/);
});

test("a guild lookup that never ends holds the first post for 2 seconds at most", async (t) => {
  useLink(t, () => "");
  const lookup = t.mock.method(
    mirrorModule,
    "prepareChannel",
    () => new Promise(() => {}),
  );
  const timers = [];
  t.mock.method(global, "setTimeout", (callback, delay) => {
    timers.push({ callback, delay });
  });
  const home = h.fakeChannel("500", "tak-challenges");
  const msg = createRemoteMessage({ channel: home, member: ann() });
  const started = startGame(msg, bob(), { color: "white" });
  for (let i = 0; i < 5; i++) await nextTurn();

  const thread = home.createdThreads[0];
  assert.deepStrictEqual(
    lookup.mock.calls.map((call) => call.arguments),
    [[thread.id]],
  );
  assert.deepStrictEqual(
    timers.map((timer) => timer.delay),
    [2000],
  );
  assert.strictEqual(thread.sent.length, 0);

  timers[0].callback();
  await started;
  assert.strictEqual(thread.sent[0].content, STARTED + turnMessage(thread));
});

test("a move made during the guild lookup keeps its inactivity timer", async (t) => {
  useLink(t, () => "");
  let release;
  t.mock.method(
    mirrorModule,
    "prepareChannel",
    () => new Promise((resolve) => (release = resolve)),
  );
  const home = h.fakeChannel("500", "tak-challenges");
  const msg = createRemoteMessage({ channel: home, member: ann() });
  const started = startGame(msg, bob(), { color: "white" });
  for (let i = 0; i < 5; i++) await nextTurn();

  const thread = home.createdThreads[0];
  const nextPlayer = () => {
    const dir = path.join(paths.channelDir(thread.id), "timers");
    const file = path.join(dir, "inactive.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).playerId;
  };
  assert.strictEqual(nextPlayer(), "111");
  await h.play(thread, ["a1"]);
  release();
  await started;
  assert.strictEqual(nextPlayer(), "222");
});

test("a guild lookup that fails leaves the game to start without the link", async (t) => {
  useLink(t, () => "");
  t.mock.method(console, "error", () => {});
  t.mock.method(mirrorModule, "prepareChannel", async () => {
    throw new Error("no guild");
  });
  const { thread, post } = await start();
  assert.strictEqual(post, STARTED + turnMessage(thread));
});

test("a remote start links PTN Ninja to the app, with no preview", async (t) => {
  useLink(t, null);
  util.setAppUrl("https://x.test");
  t.after(() => util.setAppUrl(null));
  const { thread, post } = await start();
  assert.strictEqual(
    post,
    "Ann started a game from [PTN Ninja](<https://x.test>). " +
      turnMessage(thread),
  );
});

test("a running mirror gives the app's address, and takes it back", async (t) => {
  const mirror = useMirror(t);
  assert.strictEqual(util.appName(), "[PTN Ninja](<https://x.test>)");
  mirror.stop();
  await mirror.idle();
  assert.strictEqual(util.appName(), "PTN Ninja");
});
