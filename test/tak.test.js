const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const tak = require("../commands/tak");
const resign = require("../commands/resign");
const seeks = require("../seeks");
const { createRemoteMessage } = require("../remote");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const client = { user: { id: "999" } };

function slash(channel, values, member = ann()) {
  const ix = h.interaction(channel, member);
  ix.options = h.options({ opponent: bob(), ...values });
  return ix;
}

test("/tak makes a thread, adds both players and posts the first board", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const ix = slash(home, { color: 1, size: 6, komi: 2 });
  await tak.execute(ix, client);
  const thread = home.createdThreads[0];
  assert.strictEqual(thread.name, "Ann-🆚-Bob");
  assert.deepStrictEqual(thread.addedMembers, ["111", "222"]);
  assert.deepStrictEqual(ix.replies, [
    { content: `<#${thread.id}>`, ephemeral: false },
  ]);
  assert.strictEqual(thread.sent.length, 1);
  assert.match(thread.sent[0].content, /^Your turn 1, <@111>\./);
  const game = util.getGameData({ channel: thread });
  assert.strictEqual(game.player1Id, "111");
  assert.strictEqual(game.player2Id, "222");
  assert.strictEqual(game.size, 6);
  assert.strictEqual(game.komi, 2);
  assert.strictEqual(game.opening, "swap");
  assert.strictEqual(game.inactiveInterval, 864e5);
  assert.strictEqual(
    fs.readdirSync(path.join(paths.getRoot(), "ptn")).length,
    1,
  );
});

test("/tak with color 2 puts the starter second, and takes piece counts and toggles", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(
    slash(home, {
      color: 2,
      size: 5,
      caps: 2,
      flats1: 12,
      "inactive-interval": -1,
      "flat-counts": false,
      scratchboard: false,
      blind: true,
      highlight: "pieces",
    }),
    client,
  );
  const game = util.getGameData({ channel: home.createdThreads[0] });
  assert.strictEqual(game.player1Id, "222");
  assert.strictEqual(game.player2Id, "111");
  assert.strictEqual(game.caps, 2);
  assert.strictEqual(game.flats1, 12);
  assert.strictEqual(game.inactiveInterval, -1);
  assert.strictEqual(game.flatCounts, false);
  assert.strictEqual(game.scratchboard, false);
  assert.strictEqual(game.blind, true);
  assert.strictEqual(game.hlPieces, true);
});

const BAD_OPTIONS = [
  [{ size: 9 }, "Invalid board size."],
  [{ komi: 5 }, "Invalid komi."],
  [{ opening: "x" }, "Invalid opening."],
  [{ theme: "{not json" }, "Invalid theme"],
  [
    { opponent: { id: "999", displayName: "takBot" } },
    "Sorry, I don't know how to play yet. I just facilitate games. Challenge someone else!",
  ],
];

test("/tak with no opponent posts an open game", async (t) => {
  h.useTempRoot(t);
  seeks.load();
  const home = h.fakeChannel("500", "tak-challenges");
  const ix = slash(home, { opponent: null, size: 5, komi: 2, color: 2 });
  await tak.execute(ix, client);
  const [seek] = seeks.all();
  assert.deepStrictEqual(seek.params, { size: 5, komi: 2, color: "black" });
  assert.strictEqual(seek.posterId, "111");
  assert.strictEqual(home.sent.length, 1);
  assert.strictEqual(
    home.sent[0].content,
    "Ann is looking for a game: 5x5, komi 2, black",
  );
  assert.deepStrictEqual(ix.replies, [
    {
      content: `Posted. Anyone can join it. https://discord.com/channels/g1/500/${seek.messageId}`,
      ephemeral: true,
    },
  ]);
  assert.strictEqual(home.createdThreads.length, 0);
});

test("/tak with no opponent tells the poster privately why it can't post", async (t) => {
  h.useTempRoot(t);
  seeks.load();
  const thread = h.fakeChannel("600", "", { isThread: true });
  const game = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(game);
  const home = h.fakeChannel("500", "tak-challenges");
  const cases = [
    [thread, {}, "Post it in a regular channel"],
    [game, {}, "Post it in a regular channel"],
    [home, { size: 9 }, "Invalid board size."],
  ];
  for (const [channel, values, reply] of cases) {
    const ix = slash(channel, { opponent: null, ...values });
    await tak.execute(ix, client);
    assert.deepStrictEqual(ix.replies, [{ content: reply, ephemeral: true }]);
    assert.strictEqual(channel.sent.length, 0);
  }
  assert.deepStrictEqual(seeks.all(), []);
});

test("/tak with no opponent is acknowledged before the seek is sent", async (t) => {
  h.useTempRoot(t);
  seeks.load();
  const home = h.fakeChannel("500", "tak-challenges");
  const ix = slash(home, { opponent: null });
  const send = home.send;
  let sending;
  const reached = new Promise((resolve) => (sending = resolve));
  let release;
  const held = new Promise((resolve) => (release = resolve));
  home.send = async (payload) => {
    sending();
    await held;
    return send(payload);
  };
  const done = tak.execute(ix, client);
  await reached;
  assert.strictEqual(ix.deferred, true);
  assert.strictEqual(ix.ephemeral, true);
  assert.deepStrictEqual(ix.replies, []);
  release();
  await done;
  assert.strictEqual(ix.replies.length, 1);
});

test("/tak's opponent is optional", () => {
  const [opponent] = tak.data.toJSON().options;
  assert.strictEqual(opponent.name, "opponent");
  assert.strictEqual(opponent.required, false);
});

test("the usage guide fits in one message", () => {
  const usage = fs.readFileSync(path.join(__dirname, "../USAGE.md"), "utf8");
  assert.match(
    usage,
    /Leave out the opponent to post an open game that anyone can join\./,
  );
  assert.ok(usage.length <= 2000, `${usage.length}`);
});

test("/tak refuses bad options with a private reply", async (t) => {
  h.useTempRoot(t);
  // parseTheme logs the JSON error of the bad theme
  t.mock.method(console, "log", () => {});
  for (const [values, reply] of BAD_OPTIONS) {
    const home = h.fakeChannel("500", "tak-challenges");
    const ix = slash(home, values);
    await tak.execute(ix, client);
    assert.deepStrictEqual(ix.replies, [{ content: reply, ephemeral: true }]);
    assert.strictEqual(home.createdThreads.length, 0);
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(paths.getRoot(), "ptn")), []);
});

test("prepareGame gives each bad option the reply /tak gives", (t) => {
  h.useTempRoot(t);
  t.mock.method(console, "log", () => {});
  // /tak posts an open game instead, but a game still needs someone to play
  const cases = [...BAD_OPTIONS, [{ opponent: null }, "Invalid opponent"]];
  for (const [{ opponent, ...params }, reply] of cases) {
    const out = tak.prepareGame({
      starter: { id: "111", displayName: "Ann" },
      // Discord says of takBot that it is a bot
      opponent:
        opponent === undefined
          ? { id: "222", displayName: "Bob" }
          : opponent && { ...opponent, bot: true },
      params,
      previous: null,
    });
    assert.deepStrictEqual(out, { error: reply });
  }
});

test("prepareGame writes and posts nothing", (t) => {
  h.useTempRoot(t);
  const out = tak.prepareGame({
    starter: { id: "111", displayName: "Ann" },
    opponent: { id: "222", displayName: "Bob" },
    params: { color: "white", size: 5, theme: "classic" },
    previous: null,
  });
  assert.strictEqual(out.gameData.player1Id, "111");
  assert.strictEqual(out.gameData.player2, "Bob");
  assert.strictEqual(out.gameData.gameId, undefined);
  assert.ok(out.canvas);
  assert.ok(out.theme);
  assert.deepStrictEqual(fs.readdirSync(path.join(paths.getRoot(), "ptn")), []);
  assert.deepStrictEqual(
    fs.readdirSync(path.join(paths.getRoot(), "data")),
    [],
  );
});

test("prepareGame draws with the channel's theme when none is asked for", (t) => {
  h.useTempRoot(t);
  t.mock.method(console, "error", () => {});
  const given = {
    starter: { id: "111", displayName: "Ann" },
    opponent: { id: "222", displayName: "Bob" },
    params: {},
    previous: null,
  };
  assert.strictEqual(tak.prepareGame(given).theme, "discord");
  assert.deepStrictEqual(
    tak.prepareGame({ ...given, channelTheme: "no-such-theme" }),
    { error: "Something went wrong when I tried to draw the board." },
  );
});

test("gameSummary lists only what isn't default", () => {
  const cases = [
    [{}, "6x6"],
    [
      { size: 5, komi: 2, color: "black", scratchboard: false },
      "5x5, komi 2, black, no scratch board",
    ],
    [
      { flats1: 21, caps1: 1, flats2: 30, caps2: 2 },
      "6x6, white 21/1, black 30/2",
    ],
    [
      {
        size: 6,
        komi: 0,
        opening: "swap",
        flats: 30,
        caps: 1,
        inactiveInterval: 864e5,
        scratchboard: true,
        blind: false,
        theme: "classic",
        highlight: "none",
      },
      "6x6",
    ],
    [
      {
        size: 5,
        komi: -1.5,
        color: "white",
        opening: "double black stack",
        tps: "x5/x5/x5/x5/x5 1 1",
        flats: 25,
        inactiveInterval: 1728e5,
        blind: true,
      },
      "5x5, komi -1.5, white, Double Black Stack, custom position, 25 flats, 1 cap, reminder every 2 days, blind",
    ],
    // Openings are named as /tak's choices are
    [{ opening: "no-swap" }, "6x6, No Swap"],
    [{ opening: "no-edge swap" }, "6x6, No-Edge Swap"],
    // The position, not the size option, says how big the board is
    [{ tps: "x3/x3/x3 1 1" }, "3x3, custom position"],
    [{ caps: 2 }, "6x6, 30 flats, 2 caps"],
    [
      { flats1: 20, flats2: 20, inactiveInterval: 2592e5 },
      "6x6, 20 flats, 1 cap, reminder every 3 days",
    ],
    [{ inactiveInterval: 6048e5 }, "6x6, reminder every week"],
    [{ inactiveInterval: -1 }, "6x6, no reminders"],
  ];
  for (const [params, summary] of cases) {
    assert.strictEqual(util.gameSummary(params), summary);
  }
});

test("/tak is refused while a game is in progress", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = slash(channel, {});
  await tak.execute(ix, client);
  assert.deepStrictEqual(ix.replies, [
    { content: "There's a game in progress!", ephemeral: true },
  ]);
});

test("/tak in a finished game's channel reuses the channel", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const first = h.seedGame(channel);
  await resign.execute(h.interaction(channel, ann()));
  const ix = slash(channel, { color: 2, size: 4 });
  await tak.execute(ix, client);
  assert.strictEqual(channel.createdThreads.length, 0);
  assert.strictEqual(channel.name, "Bob-🆚-Ann");
  const game = util.getGameData({ channel });
  assert.strictEqual(game.size, 4);
  assert.strictEqual(game.player1Id, "222");
  assert.notStrictEqual(game.gameId, first.gameId);
  assert.match(ix.replies[0].content, /^Your turn 1, <@222>\./);
});

test("/tak says so privately when the thread can't be made, and leaves nothing", async (t) => {
  h.useTempRoot(t);
  t.mock.method(console, "error", () => {});
  const home = h.fakeChannel("500", "tak-challenges");
  home.threads.create = () => {
    throw new Error("no threads");
  };
  const ix = slash(home, {});
  await tak.execute(ix, client);
  assert.deepStrictEqual(ix.replies, [
    { content: "I wasn't able to create a new channel.", ephemeral: true },
  ]);
  assert.deepStrictEqual(fs.readdirSync(path.join(paths.getRoot(), "ptn")), []);
  assert.deepStrictEqual(
    fs.readdirSync(path.join(paths.getRoot(), "data")),
    [],
  );
});

function ptnOf(channel) {
  const { gameId } = util.getGameData({ channel });
  return fs.readFileSync(paths.ptnFile(gameId), "utf8");
}

test("the PTN file carries the game's piece counts", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(slash(home, { caps: 2, flats: 20 }), client);
  const ptn = ptnOf(home.createdThreads[0]);
  assert.match(ptn, /\[caps "2"\]\n\[flats "20"\]\n/);
  assert.doesNotMatch(ptn, /caps[12]|flats[12]/);
});

test("the PTN file carries per-player piece counts", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(
    slash(home, { caps1: 1, flats1: 18, caps2: 0, flats2: 21 }),
    client,
  );
  const ptn = ptnOf(home.createdThreads[0]);
  assert.match(
    ptn,
    /\[caps1 "1"\]\n\[flats1 "18"\]\n\[caps2 "0"\]\n\[flats2 "21"\]\n/,
  );
  assert.doesNotMatch(ptn, /\[caps "|\[flats "/);
});

test("a game with no piece counts has none in its PTN file", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(slash(home, {}), client);
  assert.doesNotMatch(ptnOf(home.createdThreads[0]), /caps|flats/);
});

test("a rematch's PTN file carries the same piece counts", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(
    slash(home, { color: 1, caps: 2, flats: 20, flats1: 18, caps2: 0 }),
    client,
  );
  const thread = home.createdThreads[0];
  const first = ptnOf(thread);
  await resign.execute(h.interaction(thread, ann()));
  await require("../commands/rematch").execute(h.interaction(thread, ann()));
  const second = ptnOf(thread);
  assert.notStrictEqual(second, first);
  for (const tag of ["caps", "flats", "flats1", "caps2"]) {
    const line = first.match(new RegExp(`\\[${tag} "\\d+"\\]\\n`))[0];
    assert.ok(second.includes(line), tag);
  }
});

test("a game stored under the option's old name still has its scratch board off", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("700", "old-game");
  const metaDir = path.join(paths.channelDir(channel.id), "meta");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.writeFileSync(
    path.join(metaDir, "game.json"),
    JSON.stringify({ gameId: "g1", allowLinks: false }),
  );
  const game = util.getGameData({ channel });
  assert.strictEqual(game.scratchboard, false);
  assert.ok(!("allowLinks" in game));
});

test("/tak shows each default beside its option, not among the choices", () => {
  const { options } = tak.data.toJSON();
  for (const { name, description, required, choices = [] } of options) {
    if (!required) assert.match(description, /\([^()]+\)$/, name);
    assert.doesNotMatch(description, /default/i, name);
    for (const choice of choices) {
      assert.doesNotMatch(choice.name, /default/i, name);
    }
  }
});

test("each highlight is saved as the board draws it, and carries over", () => {
  const cases = [
    ["squares", {}],
    ["pieces", { hlPieces: true }],
    ["both", { hlPieces: true, hlSquares: true }],
    ["none", { hlSquares: false }],
  ];
  const tps = "x6/x6/x6/x6/x6/1,x5 2 2";
  const images = new Set();
  for (const [highlight, prefs] of cases) {
    assert.deepStrictEqual(util.getBoardPrefs({ highlight }, null), prefs);
    assert.deepStrictEqual(util.getBoardPrefs({}, prefs), prefs);
    const board = { ...prefs, size: 6, moveNumber: 2, turnMarker: "2", tps };
    const canvas = util.drawBoard({ ...board, hl: "a1" }, "discord");
    images.add(canvas.toDataURL());
  }
  assert.strictEqual(images.size, 4);
});

const ptnFiles = () => {
  const dir = path.join(paths.getRoot(), "ptn");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};
// The parser takes no 9, so a 9x9 row is written in two parts
const emptyTps = (size) => {
  const row = size > 8 ? `x8,x${size > 9 ? size - 8 : ""}` : `x${size}`;
  return `${Array(size).fill(row).join("/")} 1 1`;
};
// From Discord and from PTN Ninja, with how each is told of a refusal
const callers = {
  "/tak": async (channel, params) => {
    const ix = slash(channel, params);
    await tak.execute(ix, client);
    return ix.replies.map(({ content }) => content)[0];
  },
  "a remote start": async (channel, params) => {
    const msg = createRemoteMessage({ channel, member: ann() });
    await tak.startGame(msg, bob(), params);
    return msg.rejection;
  },
};

for (const [who, start] of Object.entries(callers)) {
  for (const size of [2, 9]) {
    test(`${who} with a ${size}x${size} TPS is refused before any thread`, async (t) => {
      h.useTempRoot(t);
      const home = h.fakeChannel("500", "tak-challenges");
      assert.strictEqual(
        await start(home, { tps: emptyTps(size) }),
        "Invalid board size.",
      );
      assert.strictEqual(home.createdThreads.length, 0);
      assert.deepStrictEqual(ptnFiles(), []);
    });
  }

  for (const size of [3, 8]) {
    test(`${who} starts a game from a ${size}x${size} TPS`, async (t) => {
      h.useTempRoot(t);
      const home = h.fakeChannel("500", "tak-challenges");
      await start(home, { tps: emptyTps(size) });
      const game = util.getGameData({ channel: home.createdThreads[0] });
      assert.strictEqual(game.size, size);
    });
  }

  test(`${who} whose board can't be drawn makes no thread`, async (t) => {
    h.useTempRoot(t);
    t.mock.method(console, "error", () => {});
    const home = h.fakeChannel("500", "tak-challenges");
    const meta = path.join(paths.channelDir(home.id), "meta");
    fs.mkdirSync(meta, { recursive: true });
    fs.writeFileSync(path.join(meta, "theme"), "no-such-theme");
    assert.strictEqual(
      await start(home, {}),
      "Something went wrong when I tried to draw the board.",
    );
    assert.strictEqual(home.createdThreads.length, 0);
    assert.deepStrictEqual(ptnFiles(), []);
  });
}

test("a remote start says when it has made a thread, though it fails", async (t) => {
  h.useTempRoot(t);
  t.mock.method(console, "error", () => {});
  const home = h.fakeChannel("500", "tak-challenges");
  home.threads.create = async () => {
    const thread = h.fakeChannel("501");
    thread.members.add = async () => {
      throw new Error("no members");
    };
    return thread;
  };
  const msg = createRemoteMessage({ channel: home, member: ann() });
  await tak.startGame(msg, bob());
  assert.strictEqual(msg.rejection, "I wasn't able to create a new channel.");
  assert.strictEqual(msg.madeThread, true);
});

// A 3x3 TPS of the given length, made long by its move number
const longTps = (length) => {
  const start = "x3/x3/x3 1 ";
  return start + "1".padStart(length - start.length, "0");
};

for (const [who, start] of Object.entries(callers)) {
  for (const [what, tps] of [
    ["x88", "x88 1 1"],
    ["a count of millions", "x8888888/x3/x3 1 1"],
    ["1001 characters", longTps(1001)],
  ]) {
    test(`${who} with a TPS of ${what} is refused before it's read`, async (t) => {
      h.useTempRoot(t);
      const home = h.fakeChannel("500", "tak-challenges");
      const before = Date.now();
      assert.strictEqual(await start(home, { tps }), "Invalid TPS notation");
      assert.ok(Date.now() - before < 500);
      assert.strictEqual(home.createdThreads.length, 0);
      assert.deepStrictEqual(ptnFiles(), []);
    });
  }

  test(`${who} takes a TPS of 1000 characters`, async (t) => {
    h.useTempRoot(t);
    const home = h.fakeChannel("500", "tak-challenges");
    await start(home, { tps: longTps(1000) });
    assert.strictEqual(home.createdThreads.length, 1);
  });

  for (const name of ["caps", "flats", "caps1", "flats1", "caps2", "flats2"]) {
    test(`${who} takes 100 ${name} and no more`, async (t) => {
      h.useTempRoot(t);
      const home = h.fakeChannel("500", "tak-challenges");
      assert.strictEqual(
        await start(home, { [name]: 101 }),
        `Invalid ${name}.`,
      );
      assert.strictEqual(home.createdThreads.length, 0);
      await start(home, { [name]: 100 });
      const game = util.getGameData({ channel: home.createdThreads[0] });
      assert.strictEqual(game[name], 100);
    });
  }
}

test("/tak's piece counts stop at 100 in Discord too", () => {
  const counts = tak.data
    .toJSON()
    .options.filter(({ name }) => /^(caps|flats)[12]?$/.test(name));
  assert.deepStrictEqual(
    counts.map(({ max_value }) => max_value),
    Array(6).fill(100),
  );
});

test("/tak in a game's channel starts though it can't be renamed", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const first = h.seedGame(channel);
  await resign.execute(h.interaction(channel, ann()));
  const failure = h.discordError(50013);
  channel.setName = async () => {
    throw failure;
  };
  const { mock } = t.mock.method(console, "error", () => {});
  await tak.execute(slash(channel, {}), client);
  await new Promise(setImmediate);
  assert.notStrictEqual(util.getGameData({ channel }).gameId, first.gameId);
  assert.deepStrictEqual(
    mock.calls.map((call) => call.arguments),
    [[failure]],
  );
});

test("a game with an opponent never pings the role", async (t) => {
  h.useTempRoot(t);
  seeks.load();
  seeks.setPingRole("123");
  t.after(() => seeks.setPingRole(null));
  const home = h.fakeChannel("500", "tak-challenges");
  home.guild = { roles: { cache: new Map([["123", {}]]) } };
  const ix = slash(home, {});
  await tak.execute(ix, client);
  const sent = [...home.sent, ...home.createdThreads[0].sent, ...ix.replies];
  assert.ok(sent.length > 1);
  for (const { content, allowedMentions } of sent) {
    assert.ok(!content.includes("<@&"), content);
    assert.strictEqual(allowedMentions?.roles, undefined);
  }
});
