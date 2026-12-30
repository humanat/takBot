const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const { chatText, createChat } = require("../mirror/chat");
const util = require("../util");
const { Partials } = require("discord.js");
const resign = require("../commands/resign");
const rematch = require("../commands/rematch");
const h = require("./helpers");

const GUILD = "10";
const THREAD = "900";
const SENT = 1_700_000_000_000;

const ann = () => ({
  ...h.fakeMember("111", "Ann"),
  displayAvatarURL: ({ size }) => `https://cdn/ann.png?size=${size}`,
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

function message(channel, content, { id = "1000", ...fields } = {}) {
  return Object.assign(
    h.discordMessage(channel, ann(), content),
    { id, guildId: GUILD, createdTimestamp: SENT },
    fields,
  );
}

const attachments = (...urls) => new Map(urls.map((url) => [url, { url }]));

// A store that keeps the chat in memory, and can be made to fail
function fakeStore() {
  const store = {
    docs: new Map(),
    calls: [],
    failures: 0,
    // What channelGames answers, by channel
    games: {},
    async channelGames(channelId) {
      return store.games[channelId] ?? [];
    },
    async writeChat(id, doc) {
      store.calls.push(["write", id]);
      if (store.failures > 0) {
        store.failures--;
        throw new Error("offline");
      }
      store.docs.set(id, doc);
    },
    async createChat(id, doc) {
      store.calls.push(["create", id]);
      if (store.failures > 0) {
        store.failures--;
        throw new Error("offline");
      }
      if (store.docs.has(id)) return false;
      store.docs.set(id, doc);
      return true;
    },
    async editChat(id, fields) {
      store.calls.push(["edit", id]);
      if (!store.docs.has(id)) return false;
      store.docs.set(id, { ...store.docs.get(id), ...fields });
      return true;
    },
    async deleteChat(ids) {
      store.calls.push(["delete", ...ids]);
      ids.forEach((id) => store.docs.delete(id));
    },
  };
  return store;
}

function setup(t, { seed, guild = GUILD } = {}) {
  h.useTempRoot(t);
  const channel = h.fakeChannel(THREAD, "Ann-🆚-Bob");
  channel.guildId = guild;
  const game = seed === null ? null : h.seedGame(channel, seed);
  const fetches = [];
  const channels = new Map();
  const client = {
    channels: {
      async fetch(id) {
        fetches.push(id);
        return channels.get(id) ?? channel;
      },
    },
  };
  const store = fakeStore();
  const errors = [];
  const timers = [];
  const chat = createChat({
    store,
    client,
    config: { guilds: { [GUILD]: {} } },
    onError: (err) => errors.push(err.message),
    setTimeout: (callback) => void timers.push(callback),
  });
  // Fires retries until there are none
  async function drain() {
    await settle();
    while (timers.length) {
      timers.splice(0).forEach((fire) => fire());
      await settle();
    }
    await chat.idle();
  }
  return {
    channel,
    game,
    client,
    channels,
    fetches,
    store,
    errors,
    timers,
    chat,
    drain,
  };
}

const chatFile = () => path.join(paths.channelDir(THREAD), "meta", "chat.json");
const lastId = () => JSON.parse(fs.readFileSync(chatFile(), "utf8")).lastId;

test("chatText keeps what people say", (t) => {
  const { channel } = setup(t, { seed: null });
  const text = (content, fields) => chatText(message(channel, content, fields));

  assert.strictEqual(text("good game"), "good game");
  assert.strictEqual(text("e4 is strong"), "e4 is strong");
  assert.strictEqual(text("a reply", { type: 19 }), "a reply");
  assert.strictEqual(text("<:tak:123> gg <a:wave:456>"), ":tak: gg :wave:");
  assert.strictEqual(text("hi <@111>", { cleanContent: "hi @Ann" }), "hi @Ann");
  assert.strictEqual(
    text("look", { attachments: attachments("https://a", "https://b") }),
    "look\nhttps://a\nhttps://b",
  );
  assert.strictEqual(
    text("", { attachments: attachments("https://a") }),
    "https://a",
  );
  assert.strictEqual(text("x".repeat(5000)).length, 4000);
});

test("chatText leaves out moves, commands, bots and notices", (t) => {
  const { channel } = setup(t, { seed: null });
  const text = (content, fields) => chatText(message(channel, content, fields));

  for (const content of ["a1", "Sa1'", "a1 {nice}", "!TAK 5", "!rng", ""]) {
    assert.strictEqual(text(content), "", content);
  }
  assert.strictEqual(text("hi", { author: { id: "9", bot: true } }), "");
  assert.strictEqual(text("hi", { webhookId: "7" }), "");
  assert.strictEqual(text("hi", { type: 6 }), "");
});

test("a message is written with every field, then after the game ends and a rematch", async (t) => {
  const { channel, game, store, chat, drain } = setup(t);
  await h.play(channel, ["a1", "e5", "b2"]);

  assert.strictEqual(chat.onCreate(message(channel, "hello")), undefined);
  await drain();
  assert.deepStrictEqual(store.docs.get("1000"), {
    gameId: game.gameId,
    channelId: THREAD,
    discordId: "111",
    name: "Ann",
    avatar: "https://cdn/ann.png?size=128",
    text: "hello",
    createdAt: new Date(SENT),
    editedAt: null,
    plyIndex: 3,
    via: "discord",
  });

  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  chat.onCreate(message(channel, "gg", { id: "1001" }));
  await drain();
  assert.strictEqual(store.docs.get("1001").gameId, game.gameId);

  await rematch.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  chat.onCreate(message(channel, "again!", { id: "1002" }));
  await drain();
  const { gameId, plyIndex } = store.docs.get("1002");
  assert.notStrictEqual(gameId, game.gameId);
  assert.strictEqual(plyIndex, 0);
});

test("a name and avatar that can't be had", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  chat.onCreate(
    message(channel, "hi", {
      member: null,
      author: { id: "333", username: "cy" },
    }),
  );
  await drain();
  const { name, avatar } = store.docs.get("1000");
  assert.deepStrictEqual({ name, avatar }, { name: "cy", avatar: null });
});

test("a channel with no game is left alone, and Discord isn't asked", async (t) => {
  const { channel, store, fetches, chat, drain } = setup(t, { seed: null });
  chat.onCreate(message(channel, "hello"));
  await drain();
  assert.deepStrictEqual(store.calls, []);
  assert.deepStrictEqual(fetches, []);
  assert.strictEqual(await chat.gameOf(THREAD), null);
});

test("another server's channel isn't mirrored", async (t) => {
  const { channel, store, fetches, chat, drain } = setup(t, { guild: "11" });
  chat.onCreate(message(channel, "hello", { guildId: "11" }));
  chat.onUpdate(
    message(channel, "a", { guildId: "11" }),
    message(channel, "b", { guildId: "11" }),
  );
  chat.onDelete(message(channel, "b", { guildId: "11" }));
  await drain();
  assert.deepStrictEqual(store.calls, []);
  // The guild is fetched once, and kept
  await chat.gameOf(THREAD);
  assert.deepStrictEqual(fetches, [THREAD]);
});

test("an ongoing blind game's chat is kept back until it ends", async (t) => {
  const { channel, game, store, chat, drain } = setup(t, {
    seed: { blind: true },
  });
  chat.onCreate(message(channel, "secret"));
  await drain();
  assert.deepStrictEqual(store.calls, []);

  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  chat.onCreate(message(channel, "gg", { id: "1001" }));
  await drain();
  assert.deepStrictEqual([...store.docs.keys()], ["1001"]);
  assert.strictEqual(store.docs.get("1001").gameId, game.gameId);
});

test("an edit changes the text, or deletes what is no longer chat", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const first = message(channel, "helo");
  chat.onCreate(first);
  await drain();

  const second = message(channel, "hello", { editedTimestamp: SENT + 5 });
  chat.onUpdate(first, second);
  await drain();
  assert.strictEqual(store.docs.get("1000").text, "hello");
  assert.deepStrictEqual(store.docs.get("1000").editedAt, new Date(SENT + 5));

  // Without a time of its own, the event's is used
  const before = Date.now();
  const third = message(channel, "hello!");
  chat.onUpdate(second, third);
  await drain();
  assert(store.docs.get("1000").editedAt >= new Date(before));

  chat.onUpdate(third, message(channel, "a1"));
  await drain();
  assert.strictEqual(store.docs.has("1000"), false);
});

test("an edit of a message never written creates nothing", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  chat.onUpdate({ partial: true }, message(channel, "new", editedAt(SENT)));
  await drain();
  assert.deepStrictEqual(store.calls, [["edit", "1000"]]);
  assert.strictEqual(store.docs.size, 0);
});

const editedAt = (editedTimestamp) => ({ editedTimestamp });

test("updates that change no text are ignored", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const same = message(channel, "hi");
  chat.onUpdate(same, message(channel, "hi"));
  chat.onUpdate(same, message(channel, "no", { partial: true }));
  // Uncached and never edited, as when an old message is pinned
  chat.onUpdate({ partial: true }, same);
  // takBot's own posts, made for PTN Ninja, aren't the gateway's to change
  chat.onUpdate({ partial: true }, message(channel, "x", { webhookId: "7" }));
  await drain();
  assert.deepStrictEqual(store.calls, []);
});

test("an edit before the first write ends with the edited text", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const first = message(channel, "helo");
  chat.onCreate(first);
  chat.onUpdate(first, message(channel, "hello", editedAt(SENT + 5)));
  await drain();
  assert.strictEqual(store.docs.get("1000").text, "hello");
});

test("an edit while the write is being retried isn't lost", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  store.failures = 1;
  const first = message(channel, "helo");
  chat.onCreate(first);
  await settle();
  chat.onUpdate(first, message(channel, "hello", editedAt(SENT + 5)));
  await drain();
  assert.strictEqual(store.docs.get("1000").text, "hello");
  assert.deepStrictEqual(store.docs.get("1000").editedAt, new Date(SENT + 5));
});

test("deletes and bulk deletes remove the messages", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const messages = ["1", "2", "3", "4"].map((id) =>
    message(channel, `m${id}`, { id }),
  );
  messages.forEach(chat.onCreate);
  await drain();

  chat.onDelete(messages[0]);
  await drain();
  assert.deepStrictEqual([...store.docs.keys()], ["2", "3", "4"]);

  chat.onBulkDelete(new Map(messages.slice(1, 3).map((m) => [m.id, m])));
  await drain();
  assert.deepStrictEqual([...store.docs.keys()], ["4"]);
});

test("a delete before the first write leaves nothing", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const msg = message(channel, "oops");
  chat.onCreate(msg);
  chat.onDelete(msg);
  await drain();
  assert.strictEqual(store.docs.size, 0);
});

test("a failed write is retried, with the game it was sent in", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  store.failures = 2;
  assert.strictEqual(chat.onCreate(message(channel, "hello")), undefined);
  await settle();
  await h.play(channel, ["a1"]);
  await drain();
  assert.strictEqual(store.docs.get("1000").plyIndex, 0);
  assert.deepStrictEqual(errors, ["offline", "offline"]);
});

test("record writes takBot's post under the given author", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const post = message(channel, "<:tak:123> from the app", {
    author: { id: "999", bot: true },
    webhookId: "7",
  });
  chat.record(post, { discordId: "222", name: "Bob", avatar: null });
  await drain();
  const { discordId, name, avatar, text, via } = store.docs.get("1000");
  assert.deepStrictEqual(
    { discordId, name, avatar, text, via },
    {
      discordId: "222",
      name: "Bob",
      avatar: null,
      text: ":tak: from the app",
      via: "app",
    },
  );
  assert.strictEqual(fs.existsSync(chatFile()), false);
});

test("record files a message under the game it was sent for", async (t) => {
  const { channel, game, store, chat, drain } = setup(t);
  await h.play(channel, ["a1", "e5"]);
  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  // Between the post and the record
  await rematch.execute(h.interaction(channel, h.fakeMember("111", "Ann")));

  const post = message(channel, "gg", { webhookId: "7" });
  const author = { discordId: "222", name: "Bob", avatar: null };
  chat.record(post, author, game.gameId);
  await drain();
  const { gameId, plyIndex } = store.docs.get("1000");
  assert.deepStrictEqual(
    { gameId, plyIndex },
    { gameId: game.gameId, plyIndex: 2 },
  );
});

test("an edit or deletion in a channel with no game queues nothing", async (t) => {
  const { channel, store, chat, drain } = setup(t, { seed: null });
  const first = message(channel, "helo");
  const second = message(channel, "hello", editedAt(SENT + 5));
  chat.onUpdate(first, second);
  chat.onUpdate(first, message(channel, "a1", editedAt(SENT + 5)));
  chat.onDelete(second);
  chat.onBulkDelete(new Map([[second.id, second]]));
  await drain();
  assert.deepStrictEqual(store.calls, []);
});

test("600 messages with the store failing leave the newest 500", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  store.failures = 600;
  for (let id = 1; id <= 600; id++) {
    chat.onCreate(message(channel, `m${id}`, { id: String(id) }));
  }
  await settle();
  store.failures = 0;
  await drain();
  assert.strictEqual(store.docs.size, 500);
  assert.strictEqual(store.docs.has("100"), false);
  assert.strictEqual(store.docs.has("101"), true);
  assert.strictEqual(errors.filter((e) => /queue is full/.test(e)).length, 1);
});

test("meta/chat.json holds the highest id written", async (t) => {
  const { channel, chat, drain } = setup(t);
  // Above 2^53, and longer is higher
  for (const id of [
    "999999999999999999",
    "1000000000000000001",
    "1000000000000000000",
  ]) {
    chat.onCreate(message(channel, "hi", { id }));
    await drain();
  }
  assert.strictEqual(lastId(), "1000000000000000001");
});

test("a deleted channel's folder isn't made again", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  store.failures = 1;
  chat.onCreate(message(channel, "bye"));
  await settle();
  fs.rmSync(paths.channelDir(THREAD), { recursive: true });
  await drain();
  assert.strictEqual(store.docs.size, 1);
  assert.strictEqual(fs.existsSync(paths.channelDir(THREAD)), false);
  assert.deepStrictEqual(errors, ["offline"]);
});

test("after stop, nothing more is written", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  store.failures = 1;
  chat.onCreate(message(channel, "hello"));
  await settle();
  chat.stop();
  chat.onCreate(message(channel, "more", { id: "1001" }));
  await drain();
  assert.deepStrictEqual(store.calls, [["write", "1000"]]);
});

// The channel's history, answered as discord.js does: the messages after an id
// that are closest to it, newest first
function history(channel, messages, { isThread = true } = {}) {
  const asked = [];
  channel.isThread = () => isThread;
  channel.messages = {
    async fetch({ limit, after }) {
      asked.push(after);
      const page = messages
        .filter(({ id }) => BigInt(id) > BigInt(after))
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
        .slice(0, limit);
      return new Map(page.reverse().map((msg) => [msg.id, msg]));
    },
  };
  return asked;
}

// Sent after the seeded game was started
const later = (channel, id, fields) =>
  message(channel, `m${id}`, {
    id: String(id),
    createdTimestamp: Date.now() + Number(id),
    ...fields,
  });

const writeLastId = (channelId, lastId) =>
  fs.writeFileSync(
    path.join(paths.channelDir(channelId), "meta", "chat.json"),
    JSON.stringify({ lastId }),
  );

const written = (store) =>
  store.calls
    .filter(([method]) => method === "write" || method === "create")
    .map(([, id]) => id);

test("catching up writes what came after the last one mirrored", async (t) => {
  const { channel, game, store, errors, chat, drain } = setup(t);
  writeLastId(THREAD, "2");
  const sent = [1, 2, 3, 4].map((id) => later(channel, id));
  sent.push(later(channel, 5, { author: { id: "9", bot: true } }));
  sent[3].editedTimestamp = SENT;
  const asked = history(channel, sent);

  await chat.catchUp([THREAD]);
  await drain();

  assert.deepStrictEqual(asked, ["2"]);
  assert.deepStrictEqual(written(store), ["3", "4"]);
  assert.deepStrictEqual(store.docs.get("3"), {
    gameId: game.gameId,
    channelId: THREAD,
    discordId: "111",
    name: "Ann",
    avatar: "https://cdn/ann.png?size=128",
    text: "m3",
    createdAt: new Date(sent[2].createdTimestamp),
    editedAt: null,
    plyIndex: null,
    via: "discord",
  });
  assert.deepStrictEqual(store.docs.get("4").editedAt, new Date(SENT));
  // Past what isn't chat too, so that it isn't fetched again
  assert.strictEqual(lastId(), "5");
  assert.deepStrictEqual(errors, []);
});

test("a thread never mirrored is read from its start", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const asked = history(channel, [later(channel, 1)]);
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(asked, ["0"]);
  assert.deepStrictEqual(written(store), ["1"]);
});

test("a channel that isn't a thread, never mirrored, isn't fetched", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  const asked = history(channel, [later(channel, 1)], { isThread: false });
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(asked, []);
  assert.deepStrictEqual(store.calls, []);
  assert.deepStrictEqual(errors, []);
  // Nothing was skipped, so what's said now moves the mark on
  chat.onCreate(later(channel, 2));
  await drain();
  assert.strictEqual(lastId(), "2");
});

test("catching up writes at most 1,000 messages", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  const sent = Array.from({ length: 1500 }, (_, i) => later(channel, i + 1));
  const asked = history(channel, sent);
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(asked.length, 10);
  assert.deepStrictEqual(
    written(store),
    sent.slice(0, 1000).map(({ id }) => id),
  );
  assert.strictEqual(lastId(), "1000");
  assert.deepStrictEqual(errors, []);
});

test("a caught-up message goes to the game it was sent in", async (t) => {
  const { channel, game, store, chat, drain } = setup(t);
  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  await rematch.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  const second = util.getGameData({ channel }).gameId;
  assert.notStrictEqual(second, game.gameId);
  const start = Date.now() - 10_000;
  store.games[THREAD] = [
    { gameId: game.gameId, createdAt: new Date(start) },
    { gameId: second, createdAt: new Date(start + 100) },
  ];
  history(
    channel,
    [-1, 0, 99, 100, 101].map((offset, i) =>
      message(channel, "hi", {
        id: String(i + 1),
        createdTimestamp: start + offset,
      }),
    ),
  );

  await chat.catchUp([THREAD]);
  await drain();

  assert.deepStrictEqual(
    [...store.docs].map(([id, { gameId }]) => [id, gameId]),
    [
      ["2", game.gameId],
      ["3", game.gameId],
      ["4", second],
      ["5", second],
    ],
  );
});

test("a current game that isn't stored yet still gets its messages", async (t) => {
  const { channel, game, store, chat, drain } = setup(t);
  store.games[THREAD] = [{ gameId: "earlier", createdAt: new Date(SENT) }];
  history(channel, [later(channel, 1)]);
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(store.docs.get("1").gameId, game.gameId);
});

test("a failed fetch is reported once, and the next channel is done", async (t) => {
  const { channel, channels, store, errors, chat, drain } = setup(t);
  channel.isThread = () => true;
  channel.messages = {
    async fetch() {
      throw new Error("Missing Access");
    },
  };
  const other = h.fakeChannel("901", "Cy-🆚-Di");
  other.guildId = GUILD;
  h.seedGame(other);
  history(other, [later(other, 2)]);
  channels.set("901", other);

  await chat.catchUp([THREAD, "901"]);
  await drain();

  assert.deepStrictEqual(errors, ["Missing Access"]);
  assert.deepStrictEqual(written(store), ["2"]);
  // Left for the next start: what's said now doesn't skip what was missed
  chat.onCreate(later(channel, 3));
  await drain();
  assert.strictEqual(store.docs.has("3"), true);
  assert.strictEqual(fs.existsSync(chatFile()), false);
});

test("a message said before its channel's turn skips nothing", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  writeLastId(THREAD, "1");
  const live = later(channel, 3);
  history(channel, [later(channel, 2), live]);

  const done = chat.catchUp([THREAD]);
  chat.onCreate(live);
  await done;
  await drain();

  assert.deepStrictEqual(written(store).sort(), ["2", "3"]);
  // Mirrored live, it isn't written again without its place in the game
  assert.strictEqual(store.docs.get("3").plyIndex, 0);
});

test("a message deleted while it's fetched isn't written", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const gone = later(channel, 1);
  channel.isThread = () => true;
  channel.messages = {
    async fetch() {
      chat.onDelete(gone);
      return new Map([[gone.id, gone]]);
    },
  };
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(store.docs.size, 0);
});

test("a caught-up author's name is the server's", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  let asked = 0;
  const guild = {
    members: {
      async fetch() {
        asked++;
        return { displayName: "Annie", displayAvatarURL: () => "annie.png" };
      },
    },
  };
  const fields = { member: null, guild, author: { id: "111", username: "a" } };
  history(channel, [later(channel, 1, fields), later(channel, 2, fields)]);
  await chat.catchUp([THREAD]);
  await drain();
  const { name, avatar } = store.docs.get("2");
  assert.deepStrictEqual(
    { name, avatar },
    { name: "Annie", avatar: "annie.png" },
  );
  assert.strictEqual(asked, 1);
});

test("the client is told of changes to messages it never saw", () => {
  const { partials } = util.createClient().options;
  assert.ok(partials.includes(Partials.Message));
  assert.ok(partials.includes(Partials.Channel));
});

test("lastId waits for every write of the page", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  writeLastId(THREAD, "0");
  history(
    channel,
    [1, 2, 3].map((id) => later(channel, id)),
  );
  store.failures = 1;

  const done = chat.catchUp([THREAD]);
  await settle();
  assert.strictEqual(store.docs.size, 2);
  assert.strictEqual(lastId(), "0");
  await drain();
  await done;
  assert.strictEqual(store.docs.size, 3);
  assert.strictEqual(lastId(), "3");
  assert.deepStrictEqual(errors, ["offline"]);
});

test("a page holding no chat still moves lastId on", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  writeLastId(THREAD, "0");
  history(channel, [later(channel, 1, { author: { id: "9", bot: true } })]);
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(store.calls, []);
  assert.strictEqual(lastId(), "1");
});

// What's said live after a catch-up that couldn't find the game mustn't move
// lastId past what was missed, which a later one then gets
async function missedThenCaughtUp({ channel, store, chat, drain }, repair) {
  chat.onCreate(later(channel, 3));
  await drain();
  assert.strictEqual(lastId(), "1");
  repair();
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(store.docs.has("2"), true);
  assert.strictEqual(lastId(), "3");
}

test("a channel Discord couldn't be asked about isn't caught up", async (t) => {
  const context = setup(t);
  const { channel, client, errors, chat, drain } = context;
  writeLastId(THREAD, "1");
  history(
    channel,
    [2, 3].map((id) => later(channel, id)),
  );
  const { fetch } = client.channels;
  client.channels.fetch = async () => {
    throw new Error("503");
  };
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(errors, ["503"]);
  client.channels.fetch = fetch;
  await missedThenCaughtUp(context, () => {});
});

test("a channel whose game couldn't be read isn't caught up", async (t) => {
  const context = setup(t);
  const { channel, game, errors, chat, drain } = context;
  writeLastId(THREAD, "1");
  history(
    channel,
    [2, 3].map((id) => later(channel, id)),
  );
  const ptn = paths.ptnFile(game.gameId);
  const text = fs.readFileSync(ptn);
  fs.rmSync(ptn);
  fs.mkdirSync(ptn);
  const repair = () => {
    fs.rmdirSync(ptn);
    fs.writeFileSync(ptn, text);
  };
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(errors.length, 1);
  repair();
  await missedThenCaughtUp(context, () => {});
});

test("a catch-up cut off by stopping leaves lastId", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  writeLastId(THREAD, "1");
  channel.isThread = () => true;
  channel.messages = {
    async fetch() {
      chat.stop();
      return new Map([["2", later(channel, 2)]]);
    },
  };
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(store.calls, []);
  assert.strictEqual(lastId(), "1");
});

test("catching up leaves a message mirrored live as it is", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const live = later(channel, 2);
  history(channel, [live]);
  chat.onCreate(live);
  await drain();
  const stored = store.docs.get("2");
  assert.strictEqual(stored.plyIndex, 0);

  for (let start = 0; start < 2; start++) {
    // As when lastId never got there
    writeLastId(THREAD, "1");
    await chat.catchUp([THREAD]);
    await drain();
    assert.deepStrictEqual(store.docs.get("2"), stored);
    assert.strictEqual(lastId(), "2");
  }
});

test("a caught-up channel's lastId reaches what was said meanwhile", async (t) => {
  const { channel, chat, drain } = setup(t);
  writeLastId(THREAD, "1");
  history(channel, []);
  const done = chat.catchUp([THREAD]);
  chat.onCreate(later(channel, 2));
  await done;
  await drain();
  assert.strictEqual(lastId(), "2");
});

test("an edit of a message being caught up reaches the stored one", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const old = later(channel, 2);
  store.docs.set("2", { text: "m2", plyIndex: 4 });
  history(channel, [old]);
  store.failures = 1;
  const done = chat.catchUp([THREAD]);
  await settle();
  chat.onUpdate(old, { ...old, content: "new", cleanContent: "new" });
  await drain();
  await done;
  const { text, plyIndex } = store.docs.get("2");
  assert.deepStrictEqual({ text, plyIndex }, { text: "new", plyIndex: 4 });
});

test("catching up keeps nothing it fetches in the cache", async (t) => {
  const { channel, chat } = setup(t);
  const asked = [];
  channel.isThread = () => true;
  channel.messages = {
    async fetch(options) {
      asked.push(options);
      return new Map();
    },
  };
  await chat.catchUp([THREAD]);
  assert.deepStrictEqual(asked, [{ limit: 100, after: "0", cache: false }]);
});
